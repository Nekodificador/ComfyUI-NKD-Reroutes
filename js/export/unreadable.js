// Imágenes que el navegador enseña pero no deja leer: las que llegan de otro
// sitio sin permiso (CORS). Con una sola dibujada, el canvas entero deja de
// poder convertirse en fichero, así que la exportación las cambia por una copia
// legible o, si no la hay, por un hueco gris, y cuenta cuántas faltan.

// Identidad de una imagen: su dirección. La misma imagen es un elemento distinto
// en el canvas clásico y en Nodes 2.0, y no puede contar dos veces.
const keyOf = (src) => src.currentSrc || src.src || src

export function isReadable(src) {
  const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })
  try {
    ctx.drawImage(src, 0, 0, 1, 1, 0, 0, 1, 1)
    ctx.getImageData(0, 0, 1, 1)
    return true
  } catch (e) {
    return e?.name !== "SecurityError"   // una imagen rota no mancha el canvas
  }
}

// Map imagen ilegible → copia legible, para las que su servidor deja pedir.
// `reload`: la respuesta guardada en caché puede ser la que vino sin permiso.
export async function readableCopies(images) {
  const copies = new Map()
  await Promise.all([...images].filter((img) => !isReadable(img)).map(async (img) => {
    let url
    try {
      const res = await fetch(keyOf(img), { cache: "reload", signal: AbortSignal.timeout(10000) })
      if (!res.ok) return
      url = URL.createObjectURL(await res.blob())
      const copy = new Image()
      copy.src = url
      await copy.decode()
      copies.set(img, copy)
    } catch { /* se queda sin copia */ } finally { if (url) URL.revokeObjectURL(url) }
  }))
  return copies
}

// Mientras dura la captura, `ctx` no dibuja ninguna imagen ilegible. Devuelve la
// función que lo quita.
export function guardDraw(ctx, copies, skipped, readable = isReadable) {
  const draw = ctx.drawImage
  ctx.drawImage = function (src, ...at) {
    const img = copies?.get(src) ?? src
    if (img !== src || readable(src)) return draw.call(this, img, ...at)
    skipped.add(keyOf(src))
    const [x, y, w = src.width, h = src.height] = at.length === 8 ? at.slice(4) : at
    this.save()
    this.fillStyle = "rgba(128,128,128,0.35)"
    this.fillRect(x, y, w, h)
    this.restore()
  }
  return () => { delete ctx.drawImage }
}

// Lo que hay que quitar al rasterizar la capa de Nodes 2.0. Las imágenes las
// vuelve a pedir html-to-image: sólo sobran las que no se dejan. Un vídeo o un
// canvas los lee del elemento, y uno ilegible haría fallar la captura entera.
export async function unreadableIn(elements, skipped) {
  const bad = elements.filter((el) => !isReadable(el))
  const copies = await readableCopies(bad.filter((el) => el.tagName === "IMG"))
  const out = new Set(bad.filter((el) => !copies.has(el)))
  for (const el of out) skipped.add(keyOf(el))
  return out
}
