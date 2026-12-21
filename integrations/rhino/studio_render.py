"""Render the host's numeric Rhino mesh in a disposable Blender process."""

import json
import math
from pathlib import Path
import sys
import time
from uuid import UUID

import bpy
from mathutils import Vector
import numpy as np


START = time.monotonic()
ASPECT = 4 / 3
MAX_TRIANGLES = 600_000


def require(condition):
    if not condition:
        raise ValueError("Invalid studio render request")


def triples(data, limit, integer=False):
    require(type(data) is list and 0 < len(data) <= limit)
    values = np.asarray(data)
    require(values.shape == (len(data), 3) and values.dtype.kind in ("iu" if integer else "iuf"))
    require(np.isfinite(values).all())
    return values


def read_parts(path):
    require(not path.is_symlink() and path.is_file() and 0 < path.stat().st_size <= 128 * 1024**2)
    with path.open("rb") as stream:
        data = json.load(stream)
    require(type(data) is dict and set(data) == {"version", "parts"})
    require(type(data["version"]) is int and data["version"] == 1)
    parts = data["parts"]
    require(type(parts) is list and 0 < len(parts) <= 2048)
    seen = set()
    available = MAX_TRIANGLES
    for part in parts:
        require(set(part) <= {"id", "vertices", "triangles", "normals", "color", "metallic", "roughness"})
        identifier = UUID(part["id"])
        require(identifier.int and identifier not in seen)
        seen.add(identifier)
        triangles = triples(part["triangles"], available, True)
        available -= len(triangles)
        points = triples(part["vertices"], 3 * len(triangles)).astype(np.float64, copy=False)
        require(triangles.min() >= 0 and triangles.max() < len(points) and np.abs(points).max() <= 1e12)
        require((triangles != np.roll(triangles, 1, axis=1)).all())
        part["vertices"] = points
        part["triangles"] = triangles.astype(np.int32, copy=False)
        if "normals" in part:
            normals = triples(part["normals"], len(points))
            lengths = np.linalg.norm(normals, axis=1)
            require(len(normals) == len(points) and np.all((lengths > 1e-8) & (lengths < 1e8)))
            part["normals"] = normals / lengths[:, None]
        color = part["color"]
        require(type(color) is list and len(color) == 3 and all(type(x) in (float, int) and 0 <= x <= 255 for x in color))
        for key in ("roughness", "metallic"):
            require(type(part[key]) in (float, int) and 0 <= part[key] <= 1)
    return parts


def limits(parts):
    low = np.min([p["vertices"].min(axis=0) for p in parts], axis=0)
    high = np.max([p["vertices"].max(axis=0) for p in parts], axis=0)
    return low, high


def spread(parts, right, up):
    # Place projected bounds largest-first. Prefer the original side of the
    # assembly and vertical separation for stacked components. Rigid translations
    # leave every individual part's shape, orientation and dimensions intact.
    boxes = []
    for part in parts:
        xy = part["vertices"] @ np.array([right, up]).T
        lo, hi = xy.min(axis=0), xy.max(axis=0)
        boxes.append((part, (lo + hi) * 0.5, (hi - lo) * 0.5))
    boxes.sort(key=lambda b: -b[2][0] * b[2][1])
    gap = 0.05
    placed = []
    for part, (x, y), (w, h) in boxes:
        if placed:
            # Cast a ray out from the part's centre in a few possible directions.
            # Intersect with expanded rectangles to find the first free position.
            blockers = np.array(placed)
            center = np.array([x, y])
            offsets = blockers[:, :2] - center
            clearance = blockers[:, 2:] + [w + gap, h + gap]
            elevation = part["vertices"][:, 2].mean()
            preferred = math.atan2(y + elevation, x)
            choices = []
            for i in range(16):
                angle = math.pi * i / 8
                direction = np.array([math.cos(angle), math.sin(angle)])
                safe = np.where(abs(direction) < 1e-10, 1e-10, direction)
                a, b = (offsets - clearance) / safe, (offsets + clearance) / safe
                enter = np.minimum(a, b).max(axis=1)
                leave = np.maximum(a, b).min(axis=1)
                # Separate already visible parts too, preserving the largest
                # piece as a fixed reference in the exploded assembly.
                distance = 2 * gap
                candidates = np.flatnonzero((leave >= distance) & (leave >= enter))
                for j in candidates[np.argsort(enter[candidates])]:
                    if enter[j] > distance:
                        break
                    if leave[j] >= distance:
                        distance = leave[j] + 1e-5
                delta = direction * distance
                cost = distance * (1.65 - 0.65 * math.cos(angle - preferred))
                choices.append((cost, delta))
            dx, dy = min(choices, key=lambda c: c[0])[1]
            part["vertices"] += right * dx + [0, 0, dy / up[2]]
            x, y = x + dx, y + dy
        placed.append((x, y, w, h))


def arrange(parts, exploded):
    low, high = limits(parts)
    size = high - low
    require(size.max() > 1e-10)
    for part in parts:
        part["vertices"] = (part["vertices"] - (low + high) / 2) * (2 / size.max())
    direction = Vector((0.61, -1, 0.69) if size[0] >= size[1] else (1, -0.61, 0.69)).normalized()
    rotation = (-direction).to_track_quat("-Z", "Y")
    right = np.array(rotation @ Vector((1, 0, 0)))
    up = np.array(rotation @ Vector((0, 1, 0)))
    if exploded and len(parts) > 1:
        spread(parts, right, up)
    low, high = limits(parts)
    for part in parts:
        part["vertices"] = (part["vertices"] - (low + high) / 2) * (2 / (high - low).max())
    projected = [p["vertices"] @ np.array([right, up]).T for p in parts]
    lo = np.min([p.min(axis=0) for p in projected], axis=0)
    hi = np.max([p.max(axis=0) for p in projected], axis=0)
    width = max((hi[1] - lo[1]) * ASPECT, hi[0] - lo[0]) * 1.21
    center = (lo + hi) / 2
    target = Vector(right * center[0] + up * (center[1] - 0.022 * width))
    return rotation, target, float(width)


def linear(channel):
    value = channel / 255
    return value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4


def finish(color, roughness, metallic):
    material = bpy.data.materials.new("Finish")
    if material.node_tree is None:
        material.use_nodes = True
    shader = material.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (*map(linear, color), 1)
    shader.inputs["Roughness"].default_value = roughness
    shader.inputs["Metallic"].default_value = metallic
    return material


def add_geometry(scene, parts):
    materials = {}
    for part in parts:
        mesh = bpy.data.meshes.new("Geometry")
        vertices, triangles = part["vertices"], part["triangles"]
        mesh.vertices.add(len(vertices))
        mesh.vertices.foreach_set("co", vertices.astype(np.float32).ravel())
        mesh.loops.add(3 * len(triangles))
        mesh.loops.foreach_set("vertex_index", triangles.ravel())
        mesh.polygons.add(len(triangles))
        mesh.polygons.foreach_set("loop_start", np.arange(0, 3 * len(triangles), 3, dtype=np.int32))
        mesh.update(calc_edges=True)
        require(not mesh.validate() and len(mesh.polygons) == len(triangles))
        if "normals" in part:
            mesh.polygons.foreach_set("use_smooth", np.ones(len(triangles), dtype=bool))
            mesh.normals_split_custom_set_from_vertices(part["normals"].tolist())
        else:
            mesh.shade_smooth()
            mesh.set_sharp_from_angle(angle=math.radians(32))
        key = (tuple(part["color"]), part["roughness"], part["metallic"])
        if key not in materials:
            materials[key] = finish(*key)
        mesh.materials.append(materials[key])
        scene.collection.objects.link(bpy.data.objects.new(str(UUID(part["id"])), mesh))


def studio(scene, rotation, target, width, floor):
    camera = bpy.data.objects.new("Studio camera", bpy.data.cameras.new("Product"))
    camera.data.type = "ORTHO"
    camera.data.ortho_scale = width
    camera.location = target + rotation @ Vector((0, 0, 7))
    camera.rotation_euler = rotation.to_euler()
    scene.collection.objects.link(camera)
    scene.camera = camera
    scene.world = bpy.data.worlds.new("Studio")
    scene.world.color = (0.6, 0.61, 0.64)
    bpy.ops.mesh.primitive_plane_add(size=100, location=(0, 0, floor - 0.0001))
    bpy.context.object.data.materials.append(finish([242, 240, 236], 0.9, 0))
    for location, power, size, color in (
        ((-3.0, -3.2, 4.5), 460, 4.0, (1.0, 0.955, 0.89)),
        ((3.2, -0.5, 2.5), 115, 3.2, (0.87, 0.935, 1.0)),
        ((0.4, 3.5, 4.0), 370, 3.0, (1.0, 0.98, 0.96)),
    ):
        light = bpy.data.lights.new("Softbox", "AREA")
        light.energy, light.shape, light.size, light.color = power, "DISK", size, color
        lamp = bpy.data.objects.new("Softbox", light)
        lamp.location = location
        lamp.rotation_euler = (-Vector(location)).to_track_quat("-Z", "Y").to_euler()
        scene.collection.objects.link(lamp)


def select_gpu():
    preferences = bpy.context.preferences.addons["cycles"].preferences
    for backend in ("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"):
        try:
            preferences.compute_device_type = backend
            preferences.refresh_devices()
            for device in preferences.devices:
                device.use = device.type == backend
            if any(device.use for device in preferences.devices):
                return True
        except (TypeError, ValueError, RuntimeError, AttributeError):
            continue
    return False


def render(scene, output):
    scene.render.engine = "CYCLES"
    scene.render.resolution_x, scene.render.resolution_y = 1200, 900
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.image_settings.color_depth = "8"
    scene.render.image_settings.compression = 75
    scene.render.filepath = str(output)
    scene.view_settings.view_transform = "Khronos PBR Neutral" if bpy.app.version >= (4, 2, 0) else "AgX"
    scene.cycles.max_bounces = 5
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = "OPENIMAGEDENOISE"
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.adaptive_threshold = 0.025
    for gpu in ([True, False] if select_gpu() else [False]):
        scene.cycles.device = "GPU" if gpu else "CPU"
        print("Cycles studio device:", scene.cycles.device, flush=True)
        scene.cycles.samples = 48 if gpu else 12
        scene.cycles.time_limit = max(1.0, 69.0 - (time.monotonic() - START))
        try:
            if "FINISHED" in bpy.ops.render.render(write_still=True):
                require(0 < output.stat().st_size < 2_400_000)
                return
        except RuntimeError:
            if not gpu:
                raise
    raise RuntimeError("Cycles render unavailable")


def main():
    require(bpy.app.background and not bpy.data.filepath)
    directory, view = sys.argv[sys.argv.index("--") + 1:]
    root = Path(directory)
    output = root / "studio.png"
    require(root.is_absolute() and root.is_dir() and not root.is_symlink())
    require(view in ("product", "exploded") and not output.exists() and not output.is_symlink())
    parts = read_parts(root / "studio.json")
    rotation, target, width = arrange(parts, view == "exploded")
    scene = bpy.context.scene
    for obj in list(scene.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    add_geometry(scene, parts)
    studio(scene, rotation, target, width, float(limits(parts)[0][2]))
    render(scene, output)


if __name__ == "__main__":
    main()
