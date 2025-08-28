/* Simple in-memory REST + Socket.IO server */
const express = require('express')
const cors = require('cors')
const { createServer } = require('http')
const { Server } = require('socket.io')

const app = express()
app.use(cors())
app.use(express.json())

/** ---- Data ---- **/
const rarities = ['consumer','industrial','mil-spec','restricted','classified','covert']

const db = {
  products: [],
  carts: new Map(),
}

const getCart = (userId) => {
  if (!db.carts.has(userId)) {
    db.carts.set(userId, {
      items: [],
      subtotal: 0,
      currency: 'USD',
      updatedAt: new Date().toISOString(),
    })
  }
  return db.carts.get(userId)
}

const requireUser = (req, res, next) => {
  const userId = req.header('x-user-id') || req.query.userId
  if (!userId) return res.status(401).json({ error: 'NO_USER' })
  req.userId = userId
  next()
}

const rand = (a,b) => Math.floor(Math.random()*(b-a+1))+a

const genProducts = (n = 80) => {
  db.products = Array.from({ length: n }).map((_, i) => {
    const id = `knife_${String(i+1).padStart(3,'0')}`
    const price = +(rand(20, 300) + Math.random()).toFixed(2)
    return {
      id,
      name: `Blade #${i+1}`,
      price,
      rarity: rarities[rand(0, rarities.length-1)],
      inStock: Math.random() > 0.2,
      tags: Math.random()>0.5 ? ['knife','limited'] : ['knife'],
      image: `https://placehold.co/400x260?text=${id}`,
      updatedAt: new Date().toISOString(),
    }
  })
}
genProducts()

const recalcCart = (cart) => {
  if (!cart) return                 // 👈 защита от undefined
  let subtotal = 0
  for (const i of cart.items) subtotal += i.price * i.qty
  cart.subtotal = +subtotal.toFixed(2)
  cart.updatedAt = new Date().toISOString()
}

/** ---- AUTH ---- **/
app.post('/api/auth/login', (req, res) => {
  const { nickname='User', avatar='/avatars/u1.png' } = req.body ?? {}
  const id = 'u_' + Math.random().toString(36).slice(2,8)
  res.json({ token: 'fake-jwt-token', user: { id, nickname, avatar } })
})
app.post('/api/auth/logout', (_req, res) => res.status(204).end())

/** ---- PRODUCTS ---- **/
app.get('/api/products', (req, res) => {
  const { q, min, max, inStock, rarity, sort, page='1', limit='20' } = req.query
  let items = [...db.products]

  if (q) items = items.filter(p => p.name.toLowerCase().includes(String(q).toLowerCase()))
  if (min) items = items.filter(p => p.price >= +min)
  if (max) items = items.filter(p => p.price <= +max)
  if (inStock === 'true' || inStock === 'false') items = items.filter(p => p.inStock === (inStock === 'true'))
  if (rarity) items = items.filter(p => p.rarity === rarity)

  if (sort === 'price_asc') items.sort((a,b)=> a.price - b.price)
  if (sort === 'price_desc') items.sort((a,b)=> b.price - a.price)

  const p = Math.max(1, +page || 1)
  const l = Math.max(1, +limit || 20)
  const start = (p-1)*l
  const slice = items.slice(start, start + l)

  res.json({ items: slice, total: items.length, page: p, limit: l })
})

app.get('/api/products/:id', (req, res) => {
  const item = db.products.find(p => p.id === req.params.id)
  if (!item) return res.status(404).json({ error: 'PRODUCT_NOT_FOUND', message: 'Product not found' })
  res.json(item)
})

/** ---- CART ---- **/
app.get('/api/cart', requireUser, (req, res) => {
  const cart = getCart(req.userId)
  res.json(cart)
})

app.post('/api/cart/add', requireUser, (req, res) => {
  const { productId, qty } = req.body
  const p = db.products.find(x => x.id === productId)
  if (!p) return res.status(404).json({ error: 'PRODUCT_NOT_FOUND' })
  if (!Number.isInteger(qty) || qty < 1) return res.status(400).json({ error: 'BAD_QTY' })
  if (!p.inStock) return res.status(409).json({ error: 'OUT_OF_STOCK' })

  const cart = getCart(req.userId)          // 👈 берём корзину пользователя
  const ex = cart.items.find(i => i.productId === productId)
  if (ex) ex.qty += qty
  else cart.items.push({ productId, name: p.name, price: p.price, qty, image: p.image, inStock: p.inStock })

  recalcCart(cart)                           // 👈 пересчитываем её, не db.cart
  io.to(`user:${req.userId}`).emit('cart.synced', { type: 'cart.synced', data: { cart } })
  res.json(cart)
})

app.post('/api/cart/update', requireUser, (req, res) => {
  const { productId, qty } = req.body
  if (!Number.isInteger(qty) || qty < 1) return res.status(400).json({ error: 'BAD_QTY' })

  const p = db.products.find(x => x.id === productId)
  const cart = getCart(req.userId)
  const item = cart.items.find(i => i.productId === productId)
  if (!p || !item) return res.status(404).json({ error: 'PRODUCT_NOT_FOUND' })

  // ... проверка PRICE_CHANGED при желании ...

  item.qty = qty
  item.price = p.price
  item.inStock = p.inStock
  recalcCart(cart)
  io.to(`user:${req.userId}`).emit('cart.synced', { type: 'cart.synced', data: { cart } })
  res.json(cart)
})

app.post('/api/cart/remove', requireUser, (req, res) => {
  const { productId } = req.body
  const cart = getCart(req.userId)
  cart.items = cart.items.filter(i => i.productId !== productId)
  recalcCart(cart)
  io.to(`user:${req.userId}`).emit('cart.synced', { type: 'cart.synced', data: { cart } })
  res.json(cart)
})

app.post('/api/checkout', requireUser, (req, res) => {
  // пример «выбиваем из наличия» купленные позиции
  const cart = getCart(req.userId)

  // опционально 409:
  // if (Math.random() < 0.2) return res.status(409).json({ error: 'CART_OUTDATED', serverCart: cart })

  for (const it of cart.items) {
    const p = db.products.find(x => x.id === it.productId)
    if (p) {
      p.inStock = false
      p.updatedAt = new Date().toISOString()
      io.emit('product.updated', {
        type: 'product.updated',
        data: { id: p.id, changes: { inStock: p.inStock, updatedAt: p.updatedAt } }
      })
    }
  }

  const orderId = 'ORD-' + new Date().toISOString().slice(0,10).replace(/-/g,'') + '-' + Math.floor(Math.random()*10000).toString().padStart(4,'0')

  db.carts.set(req.userId, { items: [], subtotal: 0, currency: 'USD', updatedAt: new Date().toISOString() })
  io.to(`user:${req.userId}`).emit('cart.synced', { type: 'cart.synced', data: { cart: getCart(req.userId) } })
  res.json({ orderId })
})

/** ---- WS ---- **/
const httpServer = createServer(app)
const io = new Server(httpServer, { cors: { origin: '*' } })

setInterval(() => {
  const p = db.products[Math.floor(Math.random()*db.products.length)]
  if (!p) return
  if (Math.random() < 0.6) {
    p.price = Math.max(1, +(p.price + (Math.random()*12 - 6)).toFixed(2))
  } else {
    p.inStock = Math.random() > 0.3
  }
  p.updatedAt = new Date().toISOString()

  io.emit('product.updated', {
    type: 'product.updated',
    data: { id: p.id, changes: { price: p.price, inStock: p.inStock, updatedAt: p.updatedAt } }
  })
}, 3000)

io.on('connection', (socket) => {
  const userId = socket.handshake.query.userId || 'guest'
  socket.join(`user:${userId}`)

  socket.on('disconnect', () => {
    // no-op
  })
})

const PORT = process.env.PORT || 3000
const WSPORT = process.env.WS_PORT || 3001
httpServer.listen(PORT, () => console.log(`REST http://localhost:${PORT}`))
io.listen(WSPORT)
console.log(`WS    ws://localhost:${WSPORT}`)
