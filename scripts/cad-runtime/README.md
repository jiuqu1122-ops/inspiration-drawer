# STEP authoring with the bundled OCCT kernel

The desktop carries Python 3.12.14 and OCP/OCCT, independent of Rhino, GUI applications and global Python. `load_workspace_dependencies` exposes `cadPython` and `cadRuntime`. Call the actual paths returned by the host, with `-I -B`; `-I` intentionally ignores ambient PYTHONPATH. Insert `cadRuntime` into sys.path to use the bundled helpers. No pip installation is needed.

```python
import sys
from pathlib import Path
sys.path.insert(0, str(Path(sys.executable).resolve().parents[1]))
from cad_helpers import read_step, write_step, inspect_shape, scale, translate, boolean
from OCP.BRepPrimAPI import BRepPrimAPI_MakeCylinder

source = read_step('original.step')
before = inspect_shape(source)
scaled = scale(source, 1.2)  # real BRep transform, not text replacement or mesh editing
tool = BRepPrimAPI_MakeCylinder(2.0, 30.0).Shape()
edited = boolean(scaled, tool, 'cut')
write_step(edited, 'edited.step')
after = inspect_shape(read_step('edited.step'))  # reopen the actual exported file
assert after['valid'] and after['solids'] > 0
print({'before': before, 'after': after})
```

Use `inspect_cad` before and after editing to obtain actual topology, millimeter bounds, solid volume and a rendered preview. Return only the actual exported path via `present`. Compare source and output hashes, geometry and the user's dimensions before reporting completion. A screenshot or a successful script exit does not prove a valid exported STEP.

STEPControl works on real solids/surfaces and compounds but does not preserve assembly labels/colors/PMI or reconstruct the source feature history. Inspection explicitly reports that limitation and detects common STEP assembly records. When the user needs assembly/metadata preservation, use the bundled OCP STEPCAF/XCAF APIs and validate that metadata, or report the limitation. Never silently flatten an assembly and call it unchanged. Invalid geometry or unsupported data must remain an explicit failure.

OCP Python bindings and proxy: Apache-2.0. OCCT kernel: LGPL-2.1 with the Open CASCADE exception. All wheel metadata, included licenses and native libraries remain in this payload. The official wheel URLs and SHA-256 values are locked in `lock.json`; no dependency is downloaded at application runtime.
