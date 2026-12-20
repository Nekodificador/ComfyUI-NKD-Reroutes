// Ejecuta los instaladores del pack uno a uno: si uno falla (el frontend cambió
// una pieza interna), avisa y siguen los demás.
export function installAll(installers, warn = console.warn) {
  for (const [name, install] of Object.entries(installers)) {
    try { install() } catch (e) { warn(`[NKD Reroutes] ${name} could not start`, e) }
  }
}
