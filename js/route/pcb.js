// Adaptador del ruteo ortogonal: lo que el motor (./router.js) no puede saber
// porque no conoce ComfyUI — dónde están los nodos, qué cable es cuál y cuándo
// merece la pena recalcular.
//
// El motor es caro (una búsqueda A* por cable), así que esto es sobre todo una
// caché. Tres reglas la gobiernan:
//
//   1. Los obstáculos se leen UNA vez por frame, no una vez por cable.
//   2. Una ruta sólo se recalcula si cambian sus extremos o si se ha movido
//      algún nodo. Lo segundo se detecta con un hash de todos los rectángulos:
//      si no cambia, las rutas guardadas siguen valiendo.
//   3. Con el ratón pulsado se rutea SÓLO lo que se ha movido. Rutearlo todo en
//      cada frame congela el canvas, pero al arrastrar un nodo únicamente
//      cambian de sitio sus cables: al resto se le sirve lo guardado. Así la
//      vista previa ES el resultado, en vez de un parecido que se despega.

import { nudgePass } from "./nudge.js"
import { offsetStrand, route } from "./router.js"

export const STUB = 24         // rabito recto obligatorio al salir de un socket
// Separación entre carriles del mismo lado de un nodo. Apretado a propósito: el
// rabito del carril más hondo es obligatorio para TODOS los cables de ese lado,
// así que con un paso grande un nodo de muchas entradas fuerza rabitos tan
// largos que el cable acaba dando la vuelta.
export const STUB_PITCH = 5
const CLEARANCE = 16    // cuánto se infla cada nodo; los carriles son sus bordes
const CACHE_MAX = 4096
// Búsquedas nuevas por frame mientras se arrastra. Los cables que se mueven al
// arrastrar un nodo son los suyos —un puñado—, así que el tope no se toca en
// uso normal; está para que un nodo con decenas de cables no pare el canvas.
const SEARCH_BUDGET = 24

// ── Carriles por el centro de los huecos estrechos ─────────────────────────
// Los carriles del router son los bordes INFLADOS de los nodos. Entre dos nodos
// apilados a menos de dos holguras (los 18 px de una columna de LoRAs) esos
// bordes caen dentro del vecino, así que por el hueco no pasa ningún carril y el
// cable o atravesaba el nodo de arriba o daba la vuelta entera por encima de la
// columna (medido). Se da un carril por el centro de cada hueco así: vertical
// entre nodos uno encima de otro, horizontal entre nodos uno al lado de otro.
// Se recalcula sólo cuando cambian los obstáculos.
export function gapLanes(rects, clearance = CLEARANCE) {
  const xs = [], ys = []
  for (let i = 0; i < rects.length; i++) {
    const [ax, ay, aw, ah] = rects[i]
    for (let j = i + 1; j < rects.length; j++) {
      const [bx, by, bw, bh] = rects[j]
      const overlapX = Math.min(ax + aw, bx + bw) - Math.max(ax, bx)
      const overlapY = Math.min(ay + ah, by + bh) - Math.max(ay, by)
      if (overlapX > 0) {
        const gap = ay < by ? by - (ay + ah) : ay - (by + bh)
        if (gap > 0 && gap < 2 * clearance) ys.push(ay < by ? ay + ah + gap / 2 : by + bh + gap / 2)
      }
      if (overlapY > 0) {
        const gap = ax < bx ? bx - (ax + aw) : ax - (bx + bw)
        if (gap > 0 && gap < 2 * clearance) xs.push(ax < bx ? ax + aw + gap / 2 : bx + bw + gap / 2)
      }
    }
  }
  return { xs, ys }
}

// ── Nodos apilados ─────────────────────────────────────────────────────────
// Con esquivar = 1 cruzar un nodo cuesta lo mismo que rodearlo, y un cable entre
// dos nodos de una columna (un LoRA al de debajo) atraviesa el de arriba porque
// tiene menos codos. Es el único caso en que ese valor estorba (para todo lo
// demás se elige a propósito): para un cable entre dos nodos uno encima de
// otro se esquiva al menos con STACK_AVOID, y con el carril del hueco baja por él.
const STACK_AVOID = 2
export function apilados(ra, rb) {
  if (!ra || !rb) return false
  const overlapX = Math.min(ra[0] + ra[2], rb[0] + rb[2]) - Math.max(ra[0], rb[0])
  const separadosY = ra[1] + ra[3] <= rb[1] || rb[1] + rb[3] <= ra[1]
  return overlapX > 0 && separadosY
}
const rectDe = (node) => node?.boundingRect ?? (node?.pos && node?.size ? [node.pos[0], node.pos[1], node.size[0], node.size[1]] : null)
function esquivarPara(graph, link) {
  if (!graph || !link) return avoidance
  const ap = apilados(rectDe(graph.getNodeById?.(link.origin_id)), rectDe(graph.getNodeById?.(link.target_id)))
  return ap ? Math.max(avoidance, STACK_AVOID) : avoidance
}

// Rectángulos de los nodos en los extremos de este tramo (no de un reroute).
function extremosSolidos(graph, link, startIsReroute, endIsReroute) {
  if (!graph || !link) return null
  const out = []
  if (!startIsReroute) { const r = rectDe(graph.getNodeById?.(link.origin_id)); if (r) out.push(r) }
  if (!endIsReroute)   { const r = rectDe(graph.getNodeById?.(link.target_id)); if (r) out.push(r) }
  return out
}

const cache = new Map()
let obstacles = []
let lanes = { xs: [], ys: [] }
let version = 0         // sube cada vez que cambia la disposición de los nodos
let lastHash = ""
let searchesThisFrame = 0
let pending = false   // quedan cables con ruta de una versión anterior (ver routeFor)
// Contador de frames. Cada ruta apunta en qué frame se usó por última vez, y
// eso es lo que distingue una ruta VIVA de un fantasma.
//
// Hace falta porque la versión no basta: los nodos por debajo del umbral no
// entran en el hash —moverlos no invalida nada, que es lo que queremos— pero
// los extremos de sus cables sí cambian. Cada frame nace una entrada nueva y
// la anterior se queda ahí, con la versión buena, indistinguible de una ruta
// de verdad. Al arrastrar una pastilla se acumulaba el rastro de todas sus
// posiciones y el reparto de pasillos apartaba el cable nuevo de todas ellas:
// cuanto más movías, más lejos se iba. Sin límite.
let tick = 0

// Cuánto cuesta atravesar un nodo, en veces lo que cuesta el aire libre. Es el
// mando de "esquivar o no": en 1 atravesar sale igual de barato que rodear y el
// cable va recto por debajo de todo; alto, lo rodea siempre. Contra el recargo
// por codo (24 dentro del motor) sale la decisión de cuánto rodeo merece la
// pena, que es lo que de verdad se está eligiendo.
let avoidance = 8

// Si el reparto de pasillos está encendido. Apagarlo es una preferencia
// legítima: en grafos ordenados a mano, un cable que se aparta 8 px de donde lo
// dejaste molesta más de lo que ayuda.
let spreadOn = true

// Altura por debajo de la cual un nodo deja de estorbar a los cables.
//
// El recargo por atravesar se paga por PÍXEL CRUZADO, o sea por el ANCHO del
// nodo — pero lo que estorba de verdad es el ALTO, que es lo que tapa. Una
// pastilla ancha y plana (un Set/Get, un nodo plegado) sale carísima de cruzar
// sin ocultar nada: medido, una de 120×24 en medio de un cable de 900 px le
// hacía dar un rodeo entero. Por eso el umbral va por altura.
let ignoreShorter = 40

// Extremos REALES de cada cable, apuntados según se dibujan.
//
// La alternativa es `getConnectionPos`, y miente: en los nodos altos de
// Nodes 2.0 devuelve la posición POR DEFECTO del socket, que puede caer una
// fila entera lejos de donde está pintado. Eso envenena a quien pregunta por un
// cable que no es el que se está dibujando —los carriles, que miran a los
// vecinos, y la plantilla de la cinta— y salen carriles en el orden equivocado
// y plantillas con la forma equivocada.
//
// Nosotros vemos los extremos buenos: el renderizador nos los pasa en cada
// frame. Guardarlos es todo lo que hace falta. Se corrige solo — el primer
// frame usa lo que haya y a partir del segundo son exactos.
const pins = new Map()  // id del cable -> { a, b }

// Una vez por frame, antes de que se dibuje ningún cable.
export function beginFrame(graph, cfg = {}) {
  tick++
  const esquivar = cfg.avoidance ?? avoidance
  const separar  = cfg.spread ?? spreadOn
  const minAlto  = cfg.ignoreShorterThan ?? ignoreShorter
  searchesThisFrame = 0
  pending = false
  // Cambiar cualquiera de los dos mandos cambia TODAS las rutas, así que
  // invalida igual que si se hubieran movido los nodos. El reparto además se
  // olvida de lo que había movido: si no, al apagarlo los cables se quedarían
  // desplazados para siempre.
  if (esquivar !== avoidance || separar !== spreadOn || minAlto !== ignoreShorter) {
    avoidance = esquivar
    ignoreShorter = minAlto
    if (separar !== spreadOn) { spreadOn = separar; nudgeMemo.clear() }
    version++
  }
  if (!graph?._nodes) return
  // Conectar o soltar un cable cambia los carriles de su lado. Soltar baja el
  // número de cables y conectar sube el último id, así que con los dos basta.
  const topo = `${graph.links?.size}|${graph.last_link_id ?? graph.state?.lastLinkId}`
  if (topo !== laneTopo) { laneTopo = topo; laneMemo = new WeakMap() }
  let hash = ""
  const rects = []
  for (const node of graph._nodes) {
    // boundingRect incluye el título y lo que el nodo tenga por fuera; pos/size
    // es el plan B para nodos que no lo expongan.
    const r = node.boundingRect ??
      (node.pos && node.size ? [node.pos[0], node.pos[1], node.size[0], node.size[1]] : null)
    // Un solo nodo raro no puede tumbar el snapshot: sin él se rutea igual, y
    // reventando aquí se queda sin rutear TODO el frame.
    if (!r) continue
    // Los nodos bajos no entran ni en la lista ni en el hash: así, además,
    // mover un Set/Get no obliga a recalcular las rutas de medio grafo.
    if (ignoreShorter > 0 && r[3] < ignoreShorter) continue
    rects.push([r[0], r[1], r[2], r[3]])
    // Redondeado a entero: un nodo no se mueve medio píxel por su cuenta, y sin
    // redondear cualquier temblor del layout invalidaría todas las rutas.
    hash += `${r[0] | 0},${r[1] | 0},${r[2] | 0},${r[3] | 0};`
  }
  if (hash !== lastHash) {
    lastHash = hash
    obstacles = rects
    lanes = gapLanes(rects)
    version++
    // Un cable sin altura apuntada (fuera de pantalla, o tras reroutes) saca
    // la de getConnectionPos, que cambia al mover su nodo sin pasar por `pins`.
    laneMemo = new WeakMap()
    if (cache.size > CACHE_MAX) { cache.clear(); pins.clear() }
  }
  if (spreadOn) separarPasillos()
}

// Reparto de los pasillos compartidos, una vez por frame y sólo cuando hay algo
// nuevo que repartir.
//
// Va aquí y no al calcular cada ruta porque es una decisión de CONJUNTO: para
// saber si dos tramos se pisan hay que tenerlos todos delante, y las rutas se
// calculan de una en una según se dibujan. De ahí que se asiente en un frame —
// se reparte lo que se dibujó en el anterior—, que es justo lo que no se nota.
// Lo que el reparto le movió a cada cable, por si hay que reutilizarlo.
//
// Al arrastrar un nodo sube la versión en cada frame y sus cables se recalculan
// DESPUÉS de que el reparto haya pasado, así que nunca les alcanza: durante el
// arrastre se juntaban otra vez en la misma columna y sólo se separaban al
// soltar. El reparto no puede correr por cable —necesita verlos todos— pero su
// resultado sí se puede reutilizar: mientras arrastras, la forma del cable
// apenas cambia y la separación que se le calculó sigue valiendo. Al soltar,
// la pasada de verdad la recalcula.
const nudgeMemo = new Map()  // id del cable -> desplazamientos por vértice

// Reaplica a una ruta recién calculada la separación que tenía la anterior.
// Sólo si la forma coincide: distinto número de vértices es otra ruta, y
// mover sus puntos a ciegas la rompería. Los extremos no se tocan nunca —
// tienen que acabar en el socket.
function reusarSeparacion(id, pts) {
  const memo = nudgeMemo.get(id)
  if (!memo || memo.length !== pts.length) return pts
  const out = pts.map(p => [p[0], p[1]])
  for (let i = 1; i < out.length - 1; i++) {
    out[i][0] += memo[i][0]
    out[i][1] += memo[i][1]
  }
  return out
}

let lastNudge = ""
function separarPasillos() {
  const vivas = []
  let sello = "v" + version
  for (const e of cache.values()) {
    if (e.version !== version || !e.raw) continue
    // Servida en el frame anterior o en este. Lo que no se ha pedido para
    // dibujar es un fantasma, aunque su versión siga valiendo.
    if (e.tick < tick - 1) continue
    vivas.push(e)
    sello += "|" + e.key
  }
  if (sello === lastNudge) return
  lastNudge = sello
  try {
    nudgePass(vivas, obstacles)
    // Apuntar lo que ha movido, para poder reutilizarlo mientras se arrastra.
    for (const e of vivas) {
      const id = e.key.split("|")[0]
      nudgeMemo.set(id, e.pts.map((p, i) => [p[0] - e.raw[i][0], p[1] - e.raw[i][1]]))
    }
  } catch (err) {
    console.warn("[NKD Reroutes] el reparto de pasillos falló", err)
  }
}

// Un nodo por debajo del umbral no es un nodo de verdad para los cables: es una
// pastilla —un Set/Get, un plegado—. Además de no estorbar como obstáculo,
// TAMPOCO TIENE CARA: el cable puede entrar y salir por el lado que le venga
// bien, como en un reroute.
//
// Sin esto, un cable hacia una pastilla que está a la izquierda tenía que
// salir por la derecha, dar la vuelta entera y volver a entrar por la izquierda
// —la convención de que una entrada mira a la izquierda—. En un nodo de verdad
// eso es correcto, porque su cuerpo está en medio. En una pastilla es una vuelta
// al mundo para nada.
function esPastilla(node) {
  if (ignoreShorter <= 0 || !node) return false
  const alto = node.boundingRect?.[3] ?? node.size?.[1]
  return alto != null && alto < ignoreShorter
}

// Reparto de carriles en un lado de un nodo.
//
// Sin esto, los cables de un mismo lado salen todos a los mismos 24 px y giran
// en la misma columna: se pisan y parecen uno solo. La regla —del original— es
// que los que SUBEN anidan pegados al nodo, el más alto primero, y los que
// BAJAN empiezan un carril más allá del último que sube, el más bajo primero.
// Sale de la geometría, sin iterar y sin estado: dos cables cualesquiera del
// mismo lado sacan siempre carriles distintos.
//
// Devuelve la longitud del rabito de ESTE socket. Como el carril depende de los
// cables VECINOS, entra en la clave de la caché: conectar o soltar un cable de
// al lado cambia este sin que se haya movido nada.
//
// Memorizado por lado de nodo: en Nodes 2.0 `inputs`/`outputs` son proxies
// reactivos de Vue y recorrerlos por cable y por frame costaba ~11 ms con 300
// cables (medido) — era casi todo el coste del PCB en régimen estable. El
// reparto depende sólo de qué cables hay en el lado (topología, ver beginFrame)
// y de las alturas de sus extremos (pins, ver routeFor): cualquiera de las dos
// cosas que cambie lo invalida.
let laneMemo = new WeakMap()   // nodo -> [mapa slot->rabito de entradas, de salidas]
let laneTopo = ""
function olvidarCarriles(node) { if (node) laneMemo.delete(node) }
export function laneStub(graph, node, isInput, slot) {
  if (!node) return STUB
  let m = laneMemo.get(node)
  if (!m) laneMemo.set(node, m = [null, null])
  const k = isInput ? 0 : 1
  return (m[k] ??= ladoCarriles(graph, node, isInput)).get(slot) ?? STUB
}
function ladoCarriles(graph, node, isInput) {
  const out = new Map()
  const slots = isInput ? node.inputs : node.outputs
  if (!slots || !node.getConnectionPos) return out

  const list = []
  for (let j = 0; j < slots.length; j++) {
    // Una salida con varios cables es UN pin y UN carril: se abren en la punta
    // del rabito, no en el nodo.
    const linkId = isInput ? slots[j].link : slots[j].links?.[0]
    if (linkId == null) continue
    const ll = graph.links?.get(Number(linkId))
    if (!ll) continue
    // Alturas vistas al dibujar si las hay; si no, lo que diga el nodo.
    const visto = pins.get(ll.id)
    let y, oy
    if (visto) {
      y  = isInput ? visto.b[1] : visto.a[1]
      oy = isInput ? visto.a[1] : visto.b[1]
    } else {
      const other = graph.getNodeById?.(isInput ? ll.origin_id : ll.target_id)
      if (!other?.getConnectionPos) continue
      y  = node.getConnectionPos(isInput, j)?.[1]
      oy = other.getConnectionPos(!isInput, isInput ? ll.origin_slot : ll.target_slot)?.[1]
    }
    if (y == null || oy == null) continue
    list.push({ j, y, up: oy <= y })
  }

  const suben = list.filter(s => s.up).sort((a, b) => a.y - b.y)
  const bajan = list.filter(s => !s.up).sort((a, b) => b.y - a.y)
  ;[...suben, ...bajan].forEach((s, carril) => out.set(s.j, STUB + carril * STUB_PITCH))
  return out
}

// Encoge un rabito que se metería en el CUERPO de otro nodo.
//
// Con dos nodos a menos de dos rabitos (24 + 24) de distancia, la punta caía
// dentro del vecino: el cable salía, se pasaba, volvía y entraba — una S en un
// hueco de 22 px (medido). clearStub no lo arregla porque aparta hacia FUERA y
// ahí el otro extremo se lo impide. Se encoge en proporción al hueco libre hasta
// el primer nodo que tapa el tramo vertical: con el rabito base queda en el
// centro del hueco, y los carriles más hondos siguen más hondos (no se aplastan
// todos al mismo tope).
function fitStub(x, dir, stub, yA, yB) {
  const y0 = Math.min(yA, yB), y1 = Math.max(yA, yB)
  let hueco = Infinity
  for (const [rx, ry, rw, rh] of obstacles) {
    if (y1 <= ry || y0 >= ry + rh) continue
    const borde = dir > 0 ? rx : rx + rw
    const d = (borde - x) * dir
    if (d > 0 && d < stub && d < hueco) hueco = d
  }
  if (hueco === Infinity) return stub
  return Math.max(0, Math.min(hueco * stub / (2 * STUB), hueco - 2))
}

// Aparta un rabito hasta que su columna quede despejada en el tramo de altura
// que el cable tiene que recorrer.
//
// Por qué hace falta: el cable baja por la columna de la punta del rabito. Si
// esa columna atraviesa otro nodo, acercarse al destino deja de valer un codo y
// pasa a valer dos —bajar antes, entrar después—, y el recargo por codo (24) se
// come de largo el desempate que prefiere bajar cerca del destino (0,25). El
// resultado es que el trazado VUELCA entero y el codo se planta al principio en
// cuanto un nodo se cruza en la columna de llegada.
//
// La respuesta no es tocar los precios sino quitar el motivo: se retrocede la
// punta hasta el borde del nodo que estorba, que es un carril libre, y desde
// ahí bajar vuelve a costar un codo. Es lo que uno haría a mano.
//
// `dir` es hacia dónde sale el rabito (-1 llegada, +1 salida) y `limite` es la
// x del otro extremo: apartarse más allá sería cruzar el cable sobre sí mismo,
// y entonces se deja como estaba y que el ruteo se apañe.
function clearStub(x, dir, yA, yB, limite) {
  const y0 = Math.min(yA, yB), y1 = Math.max(yA, yB)
  // Varias pasadas porque apartarse de un nodo puede meterte en el siguiente;
  // pocas, porque esto corre por cable y por frame.
  for (let pasada = 0; pasada < 4; pasada++) {
    let destino = null
    for (const [rx, ry, rw, rh] of obstacles) {
      const bx0 = rx - CLEARANCE, bx1 = rx + rw + CLEARANCE
      const by0 = ry - CLEARANCE, by1 = ry + rh + CLEARANCE
      if (x <= bx0 || x >= bx1) continue        // el borde exacto es carril libre
      if (y1 <= by0 || y0 >= by1) continue      // no se cruzan en altura
      const salida = dir < 0 ? bx0 : bx1        // apartarse en el sentido del rabito
      if (destino === null || (dir < 0 ? salida < destino : salida > destino)) destino = salida
    }
    if (destino === null) return x
    if (dir < 0 ? destino <= limite : destino >= limite) return x
    x = destino
  }
  return x
}

// Trazado ortogonal de emergencia: rabito, medio camino, salto, rabito. Sin
// búsqueda y sin mirar los obstáculos, así que cuesta nada.
//
// Existe porque el ruteo dice "no" en dos situaciones —el caso trivial y la
// búsqueda que se rinde— y dejar pasar la Bézier ahí significaba ver los dos
// motores a la vez en la misma pantalla. En su carril el PCB es sustituto
// completo: si no hay ruta buena, hay ruta tonta, pero ortogonal. También cubre
// el tope de búsquedas por frame al arrastrar.
function fallback(a, b, startDir, endDir, stubStart = STUB, stubEnd = STUB) {
  const sx = a[0] + (startDir === "left" ? -stubStart : stubStart)
  const ex = b[0] + (endDir   === "left" ? -stubEnd   : stubEnd)
  // El salto vertical va en la columna del rabito de LLEGADA, no por el punto
  // medio. No es estética: es la forma que saca el A* cuando no hay nada en
  // medio —su desempate cobra un pelo menos por bajar cerca del destino—, y
  // este trazado es lo que se ve mientras arrastras. Con el salto en el medio,
  // el cable cambiaba de forma al soltar y la vista previa no valía para nada.
  return simplify([[a[0], a[1]], [sx, a[1]], [ex, a[1]], [ex, b[1]], [b[0], b[1]]])
}

// Quita los puntos repetidos y los que no doblan nada. Sin esto, un cable a la
// misma altura mete tres vértices encima de la misma recta y el marcador
// central —que busca el tramo recto más largo— se cree que hay tres tramos.
function simplify(pts) {
  const out = [pts[0]]
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i], q = out[out.length - 1]
    if (Math.abs(p[0] - q[0]) < 0.01 && Math.abs(p[1] - q[1]) < 0.01) continue
    if (out.length >= 2) {
      const r = out[out.length - 2]
      const rectoX = Math.abs(r[0] - q[0]) < 0.01 && Math.abs(q[0] - p[0]) < 0.01
      const rectoY = Math.abs(r[1] - q[1]) < 0.01 && Math.abs(q[1] - p[1]) < 0.01
      if (rectoX || rectoY) out.pop()
    }
    out.push(p)
  }
  return out
}

// Devuelve siempre los vértices de un trazado ortogonal: el ruteado si se ha
// podido calcular, y si no el de emergencia.
export function routeFor(id, a, b, opts = {}) {
  const {
    pointerDown = false, startIsReroute = false, endIsReroute = false,
    graph = null, link = null,
  } = opts

  // Apuntar los extremos buenos, antes que nada. Sólo de los tramos nodo→nodo:
  // en una cadena con reroutes, todos los tramos comparten el id del cable y el
  // último en dibujarse dejaría apuntada la posición de un reroute como si
  // fuera la del socket.
  if (link && !startIsReroute && !endIsReroute) {
    const viejo = pins.get(link.id)
    if (!viejo || viejo.a[1] !== a[1] || viejo.b[1] !== b[1]) {
      // Las alturas de este cable deciden el carril de sus dos extremos.
      olvidarCarriles(graph?.getNodeById?.(link.origin_id))
      olvidarCarriles(graph?.getNodeById?.(link.target_id))
    }
    pins.set(link.id, { a: [a[0], a[1]], b: [b[0], b[1]] })
  }

  // Ni un reroute ni una pastilla tienen cara: el cable entra y sale por donde
  // va, en vez de tragarse la convención del socket y dar la vuelta al punto.
  // Las pastillas van aparte de los reroutes porque su cara elegida hay que
  // hacerla CUMPLIR (ver abajo), y la de un reroute no.
  const salidaPastilla  = Boolean(graph && link && esPastilla(graph.getNodeById?.(link.origin_id)))
  const entradaPastilla = Boolean(graph && link && esPastilla(graph.getNodeById?.(link.target_id)))
  const salidaLibre  = startIsReroute || salidaPastilla
  const entradaLibre = endIsReroute   || entradaPastilla
  // El lado libre mira a la PUNTA DEL RABITO del otro extremo, no a su socket.
  //
  // Un socket de nodo no está donde entra su cable: una salida entra por 24 px a
  // su derecha y una entrada por 24 px a su izquierda. Con un reroute casi en la
  // misma columna que el socket, el signo de dx elige un lado y la convención
  // del socket exige el contrario: el cable sale, baja, se pasa de largo y
  // vuelve — el pico que se ve en los reroutes que quedan justo encima de su
  // destino. Mirando la punta, los dos extremos apuntan al mismo sitio y el
  // cable baja de una vez, que es lo que hace la Bézier al girar el handle.
  const tipA = salidaLibre  ? a[0] : a[0] + STUB
  const tipB = entradaLibre ? b[0] : b[0] - STUB
  const startDir = salidaLibre  ? (tipB >= a[0] ? "right" : "left")  : "right"
  const endDir   = entradaLibre ? (tipA <= b[0] ? "left"  : "right") : "left"

  // Los carriles son de los lados de NODO. Un extremo en reroute se lleva el
  // rabito de siempre: los sockets que guarda el cable son los de la CADENA
  // entera, no los de este tramo, así que allí no significan nada.
  let stubStart = STUB, stubEnd = STUB
  if (graph && link) {
    if (!startIsReroute) stubStart = laneStub(graph, graph.getNodeById?.(link.origin_id), false, link.origin_slot)
    if (!endIsReroute)   stubEnd   = laneStub(graph, graph.getNodeById?.(link.target_id), true,  link.target_slot)
  }

  // Apartar los rabitos de las columnas ocupadas. Va después de los carriles
  // —el carril decide el orden entre hermanos, esto decide si esa columna es
  // viable— y antes de la clave, porque cambia la geometría de la ruta.
  if (!endIsReroute)   stubEnd   = fitStub(b[0], endDir === "left" ? -1 : 1, stubEnd, a[1], b[1])
  if (!startIsReroute) stubStart = fitStub(a[0], startDir === "left" ? -1 : 1, stubStart, a[1], b[1])
  if (endDir === "left" || endDir === "right") {
    const dir = endDir === "left" ? -1 : 1
    const punta = clearStub(b[0] + dir * stubEnd, dir, a[1], b[1], a[0])
    stubEnd = Math.abs(punta - b[0])
  }
  {
    const dir = startDir === "left" ? -1 : 1
    const punta = clearStub(a[0] + dir * stubStart, dir, a[1], b[1], b[0])
    stubStart = Math.abs(punta - a[0])
  }

  const key = `${id}|${a[0] | 0},${a[1] | 0}|${b[0] | 0},${b[1] | 0}|${startDir}>${endDir}|${stubStart},${stubEnd}`
  const hit = cache.get(key)
  if (hit && hit.version === version) { hit.tick = tick; return hit.pts }

  // Mitad de un arrastre.
  //
  // Rutear TODOS los cables en cada frame congela el canvas, pero no hace
  // falta: al mover un nodo sólo cambian de sitio SUS cables. A los demás no
  // les ha pasado nada —sus extremos son los mismos, y por tanto su clave—, así
  // que se les sirve lo que ya tenían aunque sea de una versión anterior.
  //
  // Los que sí se han movido son los que el usuario está mirando, y esos se
  // rutean de verdad. Antes aquí había un trazado de emergencia que intentaba
  // parecerse al ruteo: no miraba obstáculos ni formaba cintas, así que la
  // vista previa enseñaba una cosa y al soltar aparecía otra. Perseguir el
  // parecido es perseguirse la cola; la preview tiene que SER el resultado.
  if (pointerDown) {
    const viejo = cache.get(key)
    if (viejo) { viejo.tick = tick; return viejo.pts }
    // Tope de seguridad: arrastrar un nodo con muchísimos cables no puede
    // convertirse en cien búsquedas por frame. Pasado el tope, apaño barato —
    // feo un instante, pero el canvas responde.
    if (++searchesThisFrame > SEARCH_BUDGET) {
      return fallback(a, b, startDir, endDir, stubStart, stubEnd)
    }
  } else if (hit && ++searchesThisFrame > SEARCH_BUDGET) {
    // Fuera de un arrastre (al soltar, o un nodo que crece al ejecutar) se
    // invalida TODO y rutearlo de golpe era un frame congelado de 200 ms con 90
    // cables (medido). Se reparte: el tope de búsquedas vale también aquí, y
    // los que no caben se quedan un frame más con su ruta anterior. `pending`
    // pide al adaptador otro frame hasta que no quede ninguno.
    hit.tick = tick
    pending = true
    return hit.pts
  }

  let pts = null
  let origen = "busqueda"

  // Cinta primero: si este cable tiene hermanos al mismo nodo, copia su forma
  // en vez de buscarse la vida. Sólo en tramos nodo→nodo — con un reroute por
  // medio, los sockets que guarda el cable son los de la cadena, no los de
  // este tramo, y el par al que pertenece no significa nada.
  if (graph && link && !startIsReroute && !endIsReroute) {
    try {
      pts = strand(graph, link, a, b)
      if (pts) origen = "cinta"
    } catch (err) {
      console.warn("[NKD Reroutes] la cinta falló para el cable", id, err)
    }
  }

  try {
    if (!pts) pts = route({
      start: [a[0], a[1]],
      end:   [b[0], b[1]],
      startDir, endDir,
      obstacles,
      clearance: CLEARANCE, lanes,
      // Sólo en tramos nodo→nodo: con un reroute por medio el par de nodos del
      // cable no describe este tramo.
      blockedMult: !startIsReroute && !endIsReroute ? esquivarPara(graph, link) : avoidance,
      // Los nodos de los extremos nunca salen baratos de cruzar: con esquivar = 1
      // un cable que vuelve hacia atrás atravesaba su propio nodo de salida.
      solid: extremosSolidos(graph, link, startIsReroute, endIsReroute),
      stubStart,
      stubEnd,
      // La cara elegida para una pastilla es VINCULANTE, no decorativa.
      // Retroceder por el propio rabito es gratis en esta rejilla —mismo
      // carril, ningún codo—, así que el A* se doblaba sobre él y `simplify`
      // colapsaba el pliegue: el cable seguía entrando por el lado de siempre y
      // el cambio de cara parecía no hacer nada. Sólo para pastillas: en un
      // socket de nodo ese pliegue es útil y prohibirlo estropea los cables
      // cortos entre nodos pegados.
      enforceStart: salidaPastilla,
      enforceEnd:   entradaPastilla,
    })
  } catch (err) {
    // Una excepción escapando de aquí sube hasta el bucle de dibujado de
    // ComfyUI y deja el canvas muerto el resto de la sesión. Un cable feo es
    // un mal día; un canvas congelado es un informe de fallo.
    console.warn("[NKD Reroutes] el ruteo falló para el cable", id, err)
  }

  // route() devuelve null en el caso trivial —hay corredor recto y despejado—
  // y cuando la búsqueda se rinde. En los dos, el trazado de emergencia da la
  // misma recta que daría el ruteo, sin haberla buscado.
  if (!pts) {
    pts = fallback(a, b, startDir, endDir, stubStart, stubEnd)
    origen = "emergencia"
  }

  // `raw` es la ruta tal cual sale del cálculo; `pts` es lo que se dibuja, con
  // la separación reutilizada encima. Tienen que ir separadas: la pasada de
  // reparto rehace pts desde raw, y si raw ya viniera desplazada iría sumando
  // desplazamiento sobre desplazamiento en cada frame.
  const dibujo = reusarSeparacion(String(id), pts)
  cache.set(key, { key, raw: pts, pts: dibujo, version, tick, origen, stubStart, stubEnd, a, b })
  return dibujo
}

// ── Cintas ──────────────────────────────────────────────────────────────────
//
// Varios cables entre el MISMO par de nodos tienen que viajar juntos. Ruteados
// por separado no lo hacen: entre dos nodos las dos formas de la L cuestan casi
// lo mismo, y cada hermano se queda con una — se ven caminos completamente
// distintos para cables que van al mismo sitio, y se cruzan sin motivo.
//
// La solución no es afinar el desempate, es quitar la elección: uno de los
// cables es la PLANTILLA y los demás son esa misma forma desplazada en
// paralelo. Dos trazados idénticos desplazados no pueden cruzarse.
const LANE = 8

// Todos los cables que van del mismo nodo al mismo nodo, en un orden que no
// depende de quién se dibuje primero.
function bundle(graph, link) {
  const out = []
  for (const ll of graph.links?.values() ?? []) {
    if (ll.origin_id === link.origin_id && ll.target_id === link.target_id) out.push(ll)
  }
  out.sort((a, b) => a.origin_slot - b.origin_slot || a.target_slot - b.target_slot || a.id - b.id)
  return out
}

// Los extremos de OTRO cable: los que se le vieron al dibujarlo, y si aún no se
// ha dibujado, lo que digan sus nodos.
function endsOf(graph, ll) {
  const visto = pins.get(ll.id)
  if (visto) return visto
  const a = graph.getNodeById?.(ll.origin_id)?.getConnectionPos?.(false, ll.origin_slot)
  const b = graph.getNodeById?.(ll.target_id)?.getConnectionPos?.(true, ll.target_slot)
  return a && b ? { a: [a[0], a[1]], b: [b[0], b[1]] } : null
}

// La ruta cruda de un cable, sin caché y sin cinta. Se usa para la PLANTILLA:
// pasar por routeFor volvería a entrar en la cinta y se mordería la cola.
function rawRoute(graph, ll) {
  const e = endsOf(graph, ll)
  if (!e) return null
  const origen  = graph.getNodeById?.(ll.origin_id)
  const destino = graph.getNodeById?.(ll.target_id)
  // Los rabitos se apartan igual que en el ruteo normal. Si la plantilla se
  // calculara con reglas distintas, la cinta entera saldría con una forma que
  // ningún cable habría elegido por su cuenta.
  const s = clearStub(e.a[0] + fitStub(e.a[0],  1, laneStub(graph, origen,  false, ll.origin_slot), e.a[1], e.b[1]),  1, e.a[1], e.b[1], e.b[0])
  const t = clearStub(e.b[0] - fitStub(e.b[0], -1, laneStub(graph, destino, true,  ll.target_slot), e.a[1], e.b[1]), -1, e.a[1], e.b[1], e.a[0])
  return route({
    start: e.a, end: e.b, startDir: "right", endDir: "left",
    obstacles, clearance: CLEARANCE, lanes, blockedMult: esquivarPara(graph, ll),
    solid: extremosSolidos(graph, ll, false, false),
    stubStart: Math.abs(s - e.a[0]),
    stubEnd:   Math.abs(t - e.b[0]),
  })
}

// Este cable como hebra de su cinta, o null si no hay cinta que valga —va solo,
// o la plantilla no sirve de patrón— y entonces se rutea normal.
function strand(graph, link, a, b) {
  const hermanos = bundle(graph, link)
  if (hermanos.length < 2) return null

  const miembros = []
  for (const ll of hermanos) {
    const e = endsOf(graph, ll)
    if (e) miembros.push({ ll, a: e.a })
  }
  if (miembros.length < 2) return null

  // La plantilla es la hermana de en medio por altura de salida: así la cinta
  // se abre hacia los dos lados en vez de crecer toda hacia uno.
  miembros.sort((m, n) => m.a[1] - n.a[1] || m.a[0] - n.a[0])
  const tpl = rawRoute(graph, miembros[(miembros.length - 1) >> 1].ll)
  // offsetStrand se planta si la plantilla no tiene cuerpo que desplazar (un
  // cable recto son dos puntos) o si sus tramos no alternan bien.
  if (!tpl || tpl.length < 4) return null

  // Hacia qué lado se abre la cinta. ESTO es lo que faltaba: desplazar por un
  // múltiplo fijo ordena las hebras pero no dice de qué lado, y con el signo al
  // revés la cinta se monta invertida respecto de los carriles — las hebras se
  // cruzan y cambian de sitio en cuanto algo se recalcula.
  //
  // El primer tramo del cuerpo marca el sentido de la marcha; su normal
  // izquierda, el eje del desplazamiento. Comparando de qué lado de ese tramo
  // quedan los sockets se sabe si la normal apunta hacia ellos o en contra.
  const d = [Math.sign(tpl[2][0] - tpl[1][0]), Math.sign(tpl[2][1] - tpl[1][1])]
  const normal = [d[1], -d[0]]
  const vertical = d[0] === 0
  const ladoPines = Math.sign(vertical ? miembros[0].a[0] - tpl[1][0]
                                       : miembros[0].a[1] - tpl[1][1])
  const signo = ladoPines === Math.sign(vertical ? normal[0] : normal[1]) ? 1 : -1

  // Orden a lo largo de la marcha: la hebra más adelantada toma el carril del
  // lado de los sockets. El centro es fraccionario a propósito —con dos hebras
  // salen ±½ carril—, así la cinta queda centrada en la plantilla.
  // El desempate es por altura de salida, no por id: cuando el primer tramo va
  // en horizontal, todas las salidas del mismo nodo proyectan igual, y con el
  // id decidiendo, el orden de las hebras no tiene nada que ver con el de los
  // sockets.
  const orden = miembros
    .map(m => ({ id: m.ll.id, y: m.a[1], proy: m.a[0] * d[0] + m.a[1] * d[1] }))
    .sort((x, y) => y.proy - x.proy || x.y - y.y || x.id - y.id)
  const centro = (orden.length - 1) / 2
  const rango = orden.findIndex(o => o.id === link.id)
  if (rango < 0) return null

  return offsetStrand(tpl, a, b, (centro - rango) * LANE * signo)
}

// Radio que de verdad cabe en una esquina. Un radio fijo se come los tramos
// cortos: si vale más que la mitad de un lado, la curva de esta esquina invade
// la de la siguiente y el trazo se retuerce. La mitad es el límite exacto en el
// que dos esquinas consecutivas se tocan sin solaparse.
//
// Pero un lado que muere en un EXTREMO del cable no lo comparte con nadie: ahí
// cabe entero. Importa justo donde más se nota — el primer giro sale a 24 px
// del socket (el rabito), y a mitades ese codo no podía redondear más de 12
// aunque el mando estuviera al máximo.
export function fitRadius(prev, corner, next, radius, prevEsExtremo = false, nextEsExtremo = false) {
  if (radius <= 0) return 0
  const antes   = Math.abs(corner[0] - prev[0]) + Math.abs(corner[1] - prev[1])
  const despues = Math.abs(next[0] - corner[0]) + Math.abs(next[1] - corner[1])
  return Math.min(radius, prevEsExtremo ? antes : antes / 2, nextEsExtremo ? despues : despues / 2)
}

// Vuelca una ruta en un trazo ya empezado. Vale igual para un ctx y para un
// Path2D: los dos entienden moveTo/lineTo/arcTo.
//
// arcTo redondea la esquina EN el vértice, así que los vértices intermedios no
// se dibujan con lineTo: se pasan como el punto de esquina y la curva sale
// sola. Con radio 0 arcTo se comporta como un lineTo, así que no hace falta
// una rama aparte para las esquinas vivas.
export function emitRoute(path, pts, radius = 0) {
  path.moveTo(pts[0][0], pts[0][1])
  for (let i = 1; i < pts.length - 1; i++) {
    const r = fitRadius(pts[i - 1], pts[i], pts[i + 1], radius, i === 1, i === pts.length - 2)
    path.arcTo(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], r)
  }
  const last = pts[pts.length - 1]
  path.lineTo(last[0], last[1])
}

// Si este frame dejó cables sin rutear por el tope: el adaptador pide otro.
export const routesPending = () => pending

export function routeStats() {
  return { cached: cache.size, obstacles: obstacles.length, version }
}

// ── Chivato ─────────────────────────────────────────────────────────────────
// Para mirar en la consola del navegador por qué un cable ha salido como ha
// salido. No lo usa nada del dibujado.
export function routeDump() {
  const filas = []
  for (const [clave, e] of cache) {
    if (e.version !== version) continue
    filas.push({
      cable: clave.split("|")[0],
      de: e.a && `${e.a[0] | 0},${e.a[1] | 0}`,
      a: e.b && `${e.b[0] | 0},${e.b[1] | 0}`,
      rabitos: `${e.stubStart}/${e.stubEnd}`,
      origen: e.origen,
      codo: e.pts?.[1] && `${e.pts[1][0] | 0},${e.pts[1][1] | 0}`,
      vertices: e.pts?.length,
      ruta: JSON.stringify(e.pts),
    })
  }
  return filas
}

if (typeof window !== "undefined") {
  window.__nkdPcb = {
    dump:      routeDump,
    tabla:     () => console.table(routeDump().map(({ ruta, ...r }) => r)),
    stats:     routeStats,
    obstaculos: () => obstacles,
  }
}
