import assert from "node:assert/strict"
import { installAll } from "./installAll.js"

// uno que falla no para a los siguientes, y se dice cuál ha sido
const ran = [], warned = []
installAll({
  one: () => ran.push("one"),
  broken: () => { throw new Error("gone") },
  three: () => ran.push("three"),
}, (msg) => warned.push(msg))
assert.deepEqual(ran, ["one", "three"])
assert.equal(warned.length, 1)
assert.match(warned[0], /broken/)
