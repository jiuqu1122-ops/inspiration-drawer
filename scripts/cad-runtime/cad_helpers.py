"""OCCT helpers for real BRep editing. Import with sys.path.insert(0, cadRuntime).

Geometry edits preserve solid/surface topology. STEPControl is geometry-only:
assembly labels, colors, PMI and feature history require an explicit XDE workflow.
"""
import math
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse, BRepAlgoAPI_Common
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepGProp import BRepGProp
from OCP.Bnd import Bnd_Box
from OCP.GProp import GProp_GProps
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Reader, STEPControl_Writer, STEPControl_AsIs
from OCP.TopAbs import TopAbs_SOLID, TopAbs_FACE, TopAbs_EDGE, TopAbs_SHELL
from OCP.TopExp import TopExp_Explorer
from OCP.gp import gp_Pnt, gp_Trsf, gp_Vec


def read_step(path):
    reader = STEPControl_Reader()
    if reader.ReadFile(str(path)) != IFSelect_RetDone:
        raise ValueError("STEP parser rejected the file")
    roots = reader.TransferRoots()
    if roots < 1 or reader.NbShapes() < 1:
        raise ValueError("STEP contains no transferable geometry")
    shape = reader.OneShape()
    if shape.IsNull():
        raise ValueError("STEP contains no shape")
    return shape


def write_step(shape, path):
    if shape.IsNull() or not BRepCheck_Analyzer(shape).IsValid():
        raise ValueError("Refusing to export invalid CAD geometry")
    writer = STEPControl_Writer()
    if writer.Transfer(shape, STEPControl_AsIs) != IFSelect_RetDone:
        raise ValueError("STEP transfer failed")
    if writer.Write(str(path)) != IFSelect_RetDone:
        raise ValueError("STEP export failed")


def translate(shape, x, y, z):
    transform = gp_Trsf()
    transform.SetTranslation(gp_Vec(float(x), float(y), float(z)))
    return BRepBuilderAPI_Transform(shape, transform, True).Shape()


def scale(shape, factor, origin=(0, 0, 0)):
    if not math.isfinite(factor) or factor <= 0:
        raise ValueError("Scale must be finite and positive")
    transform = gp_Trsf()
    transform.SetScale(gp_Pnt(*origin), factor)
    return BRepBuilderAPI_Transform(shape, transform, True).Shape()


def boolean(shape, tool, operation="cut"):
    constructor = {"cut": BRepAlgoAPI_Cut, "fuse": BRepAlgoAPI_Fuse,
                   "common": BRepAlgoAPI_Common}.get(operation)
    if constructor is None:
        raise ValueError("Unknown boolean operation")
    result = constructor(shape, tool)
    result.Build()
    if not result.IsDone():
        raise ValueError("CAD boolean failed")
    output = result.Shape()
    if output.IsNull() or not BRepCheck_Analyzer(output).IsValid():
        raise ValueError("CAD boolean produced invalid geometry")
    return output


def _count(shape, kind):
    explorer = TopExp_Explorer(shape, kind)
    total = 0
    while explorer.More():
        total += 1
        if total > 100000:
            raise ValueError("CAD topology exceeds inspection budget")
        explorer.Next()
    return total


def inspect_shape(shape):
    bounds = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, bounds, False, False)
    if bounds.IsVoid() or bounds.IsWhole():
        raise ValueError("CAD has no finite bounds")
    values = list(bounds.Get())
    if any(not math.isfinite(value) or abs(value) > 1e12 for value in values):
        raise ValueError("CAD bounds are out of range")
    volume, surface = GProp_GProps(), GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, volume)
    BRepGProp.SurfaceProperties_s(shape, surface)
    solids = _count(shape, TopAbs_SOLID)
    return {"valid": bool(BRepCheck_Analyzer(shape).IsValid()),
            "solids": solids, "shells": _count(shape, TopAbs_SHELL),
            "faces": _count(shape, TopAbs_FACE), "edges": _count(shape, TopAbs_EDGE),
            "bbox": {"min": values[:3], "max": values[3:],
                     "size": [values[i+3]-values[i] for i in range(3)]},
            "volume": abs(volume.Mass()) if solids else None,
            "surfaceArea": abs(surface.Mass()),
            "units": "millimeter", "volumeUnits": "mm^3", "areaUnits": "mm^2",
            "representation": "BRep", "assemblyMetadataPreserved": False}
