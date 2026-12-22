"""Guardas de la ruta "guardar como preview" (nkd_save_preview._preview_target)."""
import os
import sys
import tempfile
import types
import importlib.util

ROOT = tempfile.mkdtemp()
DIRS = {n: os.path.join(ROOT, n) for n in ("loras", "custom_nodes", "configs", "input", "output", "temp")}
for d in DIRS.values():
    os.makedirs(d)

fp = types.ModuleType("folder_paths")
fp.get_directory_by_type = lambda t: DIRS.get(t)
fp.map_legacy = lambda n: n
fp.get_full_path = lambda folder, name: os.path.join(DIRS[folder], name) if folder in DIRS else None
sys.modules["folder_paths"] = fp

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("nkd_save_preview", os.path.join(HERE, "..", "nkd_save_preview.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


def put(folder, name):
    open(os.path.join(DIRS[folder], name), "w").close()


def img(name, **kw):
    return {"filename": name, "type": "input", **kw}


for folder, name in (("loras", "a.safetensors"), ("custom_nodes", "node.py"), ("configs", "c.yaml"),
                     ("input", "x.png"), ("input", "x.py")):
    put(folder, name)

src, stem, dst = m._preview_target("loras", "a.safetensors", img("x.png"))
assert dst == os.path.join(DIRS["loras"], "a.preview.png")

assert m._preview_target("loras", "a.safetensors", img("x.py")) is None, "non-image source"
assert m._preview_target("custom_nodes", "node.py", img("x.png")) is None, "code folder"
assert m._preview_target("configs", "c.yaml", img("x.png")) is None, "config folder"
assert m._preview_target("loras", "a.safetensors", img("x.png", type="custom_nodes")) is None
assert m._preview_target("loras", "a.safetensors", img("x.png", subfolder="../custom_nodes")) is None
assert m._preview_target("loras", "a.safetensors", "x.png") is None
if __name__ == "__main__":
    print("ok")
