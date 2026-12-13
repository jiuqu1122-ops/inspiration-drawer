"""Bounded STEP inspection, real OCCT topology and software-rendered preview.

CLI: python -I -B cad_worker.py --inspect ABS_STEP [--preview ABS_NEW_PNG]
The parent pins a private source snapshot, enforces its root and kills this worker
on timeout. stdout ends in CAD_RESULT:<json>; OCCT's native diagnostics can precede it.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import struct
import sys
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cad_helpers import read_step, inspect_shape


def preview(shape, bbox, path):
    from OCP.BRep import BRep_Tool
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopLoc import TopLoc_Location
    from OCP.TopoDS import TopoDS
    width, height = 960, 720
    extent = max(bbox["size"])
    if extent <= 0:
        raise ValueError("CAD has no visible extent")
    mesh = BRepMesh_IncrementalMesh(shape, max(extent/140.0, 1e-5), False, 0.45, False)
    mesh.Perform()
    faces = TopExp_Explorer(shape, TopAbs_FACE)
    triangles = []
    while faces.More():
        face = TopoDS.Face_s(faces.Current())
        location = TopLoc_Location()
        tessellation = BRep_Tool.Triangulation_s(face, location)
        if tessellation is not None:
            transform = location.Transformation()
            for index in range(1, tessellation.NbTriangles()+1):
                indices = tessellation.Triangle(index).Get()
                points = []
                for vertex in indices:
                    point = tessellation.Node(vertex).Transformed(transform)
                    x,y,z = point.X(),point.Y(),point.Z()
                    points.append(((x-y)*0.70710678, (x+y)*0.40824829-z*0.81649658,
                                   (x+y+z)*0.57735027))
                triangles.append(points)
                if len(triangles) > 120000:
                    raise ValueError("CAD preview triangle budget exceeded")
        faces.Next()
    if not triangles:
        raise ValueError("CAD has no triangulatable faces")
    xs = [p[0] for t in triangles for p in t]
    ys = [p[1] for t in triangles for p in t]
    scale = min((width-80)/max(max(xs)-min(xs),1e-9),
                (height-80)/max(max(ys)-min(ys),1e-9))
    center = ((min(xs)+max(xs))/2,(min(ys)+max(ys))/2)
    data = bytearray([244,246,248])*(width*height)
    depth = [-math.inf]*(width*height)
    raster_work = 0
    for triangle in triangles:
        points = [((p[0]-center[0])*scale+width/2,(p[1]-center[1])*scale+height/2,p[2]) for p in triangle]
        a,b,c = points
        denominator = (b[1]-c[1])*(a[0]-c[0])+(c[0]-b[0])*(a[1]-c[1])
        if abs(denominator) < 1e-9:
            continue
        left,right = max(0,int(min(p[0] for p in points))),min(width-1,math.ceil(max(p[0] for p in points)))
        top,bottom = max(0,int(min(p[1] for p in points))),min(height-1,math.ceil(max(p[1] for p in points)))
        raster_work += (right-left+1)*(bottom-top+1)
        if raster_work > 30000000:
            raise ValueError("CAD preview raster budget exceeded")
        # Light the actual triangle normals so separate CAD faces remain legible.
        first = [triangle[1][i]-triangle[0][i] for i in range(3)]
        second = [triangle[2][i]-triangle[0][i] for i in range(3)]
        normal = [first[1]*second[2]-first[2]*second[1],
                  first[2]*second[0]-first[0]*second[2],
                  first[0]*second[1]-first[1]*second[0]]
        length = math.sqrt(sum(value*value for value in normal))
        light = abs((-0.3*normal[0]-0.5*normal[1]+0.8*normal[2])/(length*math.sqrt(0.98))) if length else 0
        intensity = 0.4+0.6*min(1,light)
        color = tuple(int(value*intensity) for value in (111,169,211))
        for y in range(top,bottom+1):
            for x in range(left,right+1):
                u = ((b[1]-c[1])*(x-c[0])+(c[0]-b[0])*(y-c[1]))/denominator
                v = ((c[1]-a[1])*(x-c[0])+(a[0]-c[0])*(y-c[1]))/denominator
                if u < -1e-7 or v < -1e-7 or u+v > 1.0000001:
                    continue
                z = u*a[2]+v*b[2]+(1-u-v)*c[2]
                at = y*width+x
                if z > depth[at]:
                    depth[at] = z
                    data[at*3:at*3+3] = bytes(color)
    def chunk(name,value):
        return struct.pack(">I",len(value))+name+value+struct.pack(">I",zlib.crc32(name+value)&0xffffffff)
    rows = b"".join(b"\0"+data[y*width*3:(y+1)*width*3] for y in range(height))
    png = b"\x89PNG\r\n\x1a\n"+chunk(b"IHDR",struct.pack(">IIBBBBB",width,height,8,2,0,0,0))
    png += chunk(b"IDAT",zlib.compress(rows,6))+chunk(b"IEND",b"")
    with open(path,"xb") as output:
        output.write(png)
    return {"path":str(path),"name":Path(path).name,"mediaType":"image/png", "bytes":len(png),
            "width":width,"height":height,"triangles":len(triangles)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--inspect",required=True)
    parser.add_argument("--preview")
    args = parser.parse_args()
    path = Path(args.inspect)
    if not path.is_absolute() or path.suffix.lower() not in (".step",".stp"):
        raise ValueError("Expected an absolute STEP/STP pathname")
    info = path.stat()
    if not path.is_file() or info.st_size > 128*1024*1024 or info.st_nlink != 1 or path.is_symlink():
        raise ValueError("STEP input must be a bounded ordinary file")
    source = path.read_bytes()
    shape = read_step(path)
    result = {"operation":"cad_inspect","parsed":True,"inputSha256":hashlib.sha256(source).hexdigest(),
              **inspect_shape(shape),"files":[],"imageCount":0,
              "warnings":["Geometry inspection does not preserve assembly labels, colors, PMI or feature history."]}
    if b"NEXT_ASSEMBLY_USAGE_OCCURRENCE" in source:
        result["assemblyDetected"] = True
        result["warnings"].append("An assembly was detected. Use OCCT XDE/STEPCAF to preserve assembly metadata when editing; do not flatten it silently.")
    else:
        result["assemblyDetected"] = False
    if args.preview:
        try:
            result["files"] = [preview(shape,result["bbox"],Path(args.preview))]
            result["imageCount"] = 1
        except Exception as error:
            result["warnings"].append("Preview unavailable: "+str(error))
    print("CAD_RESULT:"+json.dumps(result,ensure_ascii=True,allow_nan=False,separators=(",",":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("CAD_RESULT:"+json.dumps({"operation":"cad_inspect","parsed":False,"valid":False,
              "error":str(error)},ensure_ascii=True,separators=(",",":")))
        sys.exit(2)
