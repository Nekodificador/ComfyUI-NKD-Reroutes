import assert from "node:assert/strict"
import { test } from "node:test"
import { route } from "./router.js"

// Red de seguridad del cambio 4 de router.js (velocidad de astar). La huella de
// abajo es la de 400 escenas aleatorias (semilla fija) ruteadas con el router
// ORIGINAL, antes de tocarlo. Si cambia, las rutas ya no son las del motor de
// origen: o es un fallo, o es un cambio de geometría a propósito y entonces se
// regenera la huella sabiéndolo.
const HUELLA = "87fa8112"

export function escenas(n = 400) {
  let seed = 7
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const out = []
  for (let k = 0; k < n; k++) {
    const obstacles = []
    const N = 5 + Math.floor(rnd() * 80)
    for (let i = 0; i < N; i++) obstacles.push([rnd() * 3000, rnd() * 2000, 80 + rnd() * 300, 30 + rnd() * 300])
    const lado = () => (rnd() < 0.5 ? "right" : "left")
    out.push({
      start: [rnd() * 3000, rnd() * 2000], end: [rnd() * 3000, rnd() * 2000],
      startDir: rnd() < 0.8 ? "right" : lado(), endDir: rnd() < 0.8 ? "left" : lado(),
      obstacles, blockedMult: [1, 2, 8, 20][Math.floor(rnd() * 4)],
      enforceStart: rnd() < 0.2, enforceEnd: rnd() < 0.2,
      solid: rnd() < 0.5 ? obstacles.slice(0, 2) : null,
      lanes: { xs: [rnd() * 3000], ys: [rnd() * 2000] },
    })
  }
  return out
}

export function huella(fn) {
  let h = 2166136261
  for (const e of escenas()) {
    const s = JSON.stringify(fn(e))
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0
  }
  return h.toString(16)
}

test("las rutas son las mismas que las del motor original", () => {
  assert.equal(huella(route), HUELLA)
})
