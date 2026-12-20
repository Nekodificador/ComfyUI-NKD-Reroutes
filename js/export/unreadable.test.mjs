import assert from "node:assert/strict"
import { guardDraw } from "./unreadable.js"

// ctx de mentira: apunta lo que se dibuja y los huecos que se rellenan
class Ctx {
  drawn = []; filled = []
  drawImage(...a) { this.drawn.push(a) }
  fillRect(...a) { this.filled.push(a) }
  save() {} restore() {}
}
const ok = { src: "ok" }, far = { src: "far", width: 40, height: 30 }, twin = { src: "far", width: 40, height: 30 }
const saved = { src: "saved" }, copy = { src: "copy" }
const ctx = new Ctx(), skipped = new Set()
const unguard = guardDraw(ctx, new Map([[saved, copy]]), skipped, (i) => i === ok)

ctx.drawImage(ok, 1, 2, 3, 4)
ctx.drawImage(saved, 5, 6)
assert.deepEqual(ctx.drawn, [[ok, 1, 2, 3, 4], [copy, 5, 6]])   // legible tal cual; ilegible con copia, la copia

// sin copia: un hueco en el destino, en las tres formas de llamar a drawImage
ctx.drawImage(far, 1, 2)
ctx.drawImage(far, 1, 2, 10, 20)
ctx.drawImage(twin, 0, 0, 40, 30, 7, 8, 9, 10)
assert.equal(ctx.drawn.length, 2)
assert.deepEqual(ctx.filled, [[1, 2, 40, 30], [1, 2, 10, 20], [7, 8, 9, 10]])
assert.deepEqual([...skipped], ["far"])   // la misma imagen cuenta una vez

unguard()
ctx.drawImage(far, 0, 0)
assert.equal(ctx.drawn.length, 3)
