# Guardar una imagen como preview de un modelo/LoRA — la ÚNICA pieza de servidor
# de NKD Reroutes (el pack sigue sin nodos). Escribe un sidecar
# "<modelo>.preview.<ext>" junto al fichero del modelo, que es de donde el core
# lee las previews. La imagen fuente ya está en el servidor (output/temp/input),
# así que se copia; no se sube nada.
import os
import glob
import shutil
import logging

import folder_paths

ALLOWED_TYPES = ("output", "temp", "input")
# Un sidecar es SIEMPRE una imagen.
IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".gif")
# Carpetas registradas en ComfyUI que no contienen modelos.
BLOCKED_FOLDERS = ("custom_nodes", "configs")


def _resolve_source(image):
    """Ruta en disco de la imagen fuente {type, subfolder, filename}, con guardas
    contra path-traversal (tiene que quedar dentro de su directorio base)."""
    itype = image.get("type", "output")
    if itype not in ALLOWED_TYPES:
        return None
    base = folder_paths.get_directory_by_type(itype)
    filename = image.get("filename") or ""
    if not base or not filename:
        return None
    subfolder = image.get("subfolder") or ""
    absbase = os.path.abspath(base)
    full = os.path.abspath(os.path.join(base, subfolder, filename))
    if full != absbase and not full.startswith(absbase + os.sep):
        return None
    return full if os.path.isfile(full) else None


def _preview_target(folder, filename, image):
    """(origen, modelo sin extensión, destino) o None si la petición no es válida."""
    if not isinstance(folder, str) or not isinstance(filename, str) or not isinstance(image, dict):
        return None
    if folder_paths.map_legacy(folder) in BLOCKED_FOLDERS or folder in BLOCKED_FOLDERS:
        return None
    ext = os.path.splitext(str(image.get("filename") or ""))[1].lower()
    if ext not in IMAGE_EXTS:
        return None
    model_path = folder_paths.get_full_path(folder, filename)
    if not model_path or not os.path.isfile(model_path):
        return None
    src = _resolve_source(image)
    if not src:
        return None
    stem = os.path.splitext(model_path)[0]
    return src, stem, stem + ".preview" + ext


def _register_routes() -> None:
    from aiohttp import web
    from server import PromptServer

    routes = PromptServer.instance.routes

    @routes.get("/nkd/reroutes/save_preview")
    async def _can_save_preview(request):   # el menú sólo ofrece guardar si esto responde
        return web.json_response({"ok": True})

    @routes.post("/nkd/reroutes/save_preview")
    async def _save_preview(request):
        if request.headers.get("Sec-Fetch-Site") == "cross-site":
            return web.json_response({"error": "cross-site request"}, status=403)
        try:
            body = await request.json()
            folder, filename = body.get("folder"), body.get("filename")  # nombre del modelo (con subcarpeta)
            image = body.get("image") or {}
        except Exception:
            return web.json_response({"error": "bad json"}, status=400)

        target = _preview_target(folder, filename, image)
        if not target:
            return web.json_response({"error": "invalid model or image"}, status=400)
        src, stem, dst = target

        try:
            # Quitar previews anteriores para no dejar dos sidecar del mismo modelo.
            for old in glob.glob(glob.escape(stem) + ".preview.*"):
                if os.path.splitext(old)[1].lower() not in IMAGE_EXTS:
                    continue
                try:
                    os.remove(old)
                except OSError:
                    pass
            shutil.copyfile(src, dst)
        except OSError as exc:
            logging.warning("[NKD Reroutes] preview not saved: %s", exc)
            return web.json_response({"error": "could not write the preview"}, status=500)

        return web.json_response({"ok": True, "preview": os.path.basename(dst)})


try:
    _register_routes()
    logging.info("[NKD Reroutes] save-preview route ready at /nkd/reroutes/save_preview")
except Exception as _exc:   # sin servidor (tests), o ya registrada
    logging.warning("[NKD Reroutes] save-preview route NOT registered (%s: %s)",
                    type(_exc).__name__, _exc)
