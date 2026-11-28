import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  normalizeMessageContent,
  proto,
  generateWAMessageContent,
  generateWAMessageFromContent,
  prepareWAMessageMedia,
} from '@whiskeysockets/baileys'
import * as webpmuxNS from 'node-webpmux'
import pino from 'pino'
import readline from 'readline/promises'
import { execFile, spawn } from 'child_process'
import { once } from 'events'
import { promisify } from 'util'
import { existsSync } from 'fs'
import fs from 'fs/promises'

const webpmux = webpmuxNS.default ?? webpmuxNS

const PACK = 'mibot'
const MAX_JOBS = 4
const MAX_AGE_SECONDS = 120

const logger = pino({ level: 'silent' })
const run = promisify(execFile)
const TMP = 'tmp'

let tail = Promise.resolve()

function inQueue(fn) {
  const job = tail.then(fn)
  tail = job.catch(() => {})
  return job
}

function ffmpeg(input, outExt, args, inArgs = []) {
  return inQueue(async () => {
    const id = `${Date.now()}${Math.random().toString(36).slice(2)}`
    const inp = `${TMP}/${id}.in`
    const out = `${TMP}/${id}.${outExt}`
    await fs.writeFile(inp, input)
    try {
      await run('ffmpeg', ['-y', '-loglevel', 'error', ...inArgs, '-i', inp, ...args, out], {
        timeout: 300000,
        maxBuffer: 10 * 1024 * 1024,
      })
      return await fs.readFile(out)
    } finally {
      await fs.rm(inp, { force: true }).catch(() => {})
      await fs.rm(out, { force: true }).catch(() => {})
    }
  })
}

const VIDEO_LEVELS = [
  { fps: 15, q: 40 },
  { fps: 15, q: 18 },
  { fps: 12, q: 8 },
  { fps: 12, q: 2 },
  { fps: 10, q: 1 },
  { fps: 8, q: 1 },
]
const IMAGE_QUALITY = [80, 60, 40, 25]
const BASE =
  'scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000'

const FONT = [
  'C:/Windows/Fonts/arialbd.ttf',
  '/data/data/com.termux/files/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
].find((f) => existsSync(f))

const esc = (s) => s.replace(/[\\':[\]]/g, (c) => '\\' + c)

function wrapText(text) {
  const lines = []
  let cur = ''
  for (const w of text.split(/\s+/).filter(Boolean)) {
    const c = cur ? cur + ' ' + w : w
    if (c.length <= 13) cur = c
    else {
      if (cur) lines.push(cur)
      cur = w.slice(0, 13)
    }
  }
  if (cur) lines.push(cur)
  return lines.join('\n')
}

async function toSticker(buf, isVideo, text, maxLevels = 4) {
  const limit = isVideo ? 480 * 1024 : 280 * 1024
  const levels = isVideo ? VIDEO_LEVELS.slice(0, maxLevels) : IMAGE_QUALITY

  let textFile = null
  let textFilter = ''
  if (text) {
    textFile = `${TMP}/${Date.now()}${Math.random().toString(36).slice(2)}.txt`
    await fs.writeFile(textFile, wrapText(text))
    textFilter =
      `,drawtext=fontfile='${esc(FONT)}':textfile='${textFile}':fontcolor=white:fontsize=48:` +
      'bordercolor=black:borderw=3:x=(w-text_w)/2:y=h-th-25'
  }

  try {
    let best = null
    for (const lv of levels) {
      const vf = BASE + (isVideo ? `,fps=${lv.fps}` : '') + textFilter
      const out = await ffmpeg(buf, 'webp', [
        '-vf', vf,
        '-vcodec', 'libwebp', '-q:v', String(isVideo ? lv.q : lv),
        '-lossless', '0', '-compression_level', '6', '-preset', 'default',
        '-pix_fmt', 'yuva420p', '-an',
        ...(isVideo ? ['-t', '12', '-loop', '0', '-auto-alt-ref', '0', '-fps_mode', 'passthrough'] : []),
      ])
      if (out.length <= limit) return out
      if (!best || out.length < best.length) best = out
    }
    return best
  } finally {
    if (textFile) await fs.rm(textFile, { force: true }).catch(() => {})
  }
}

async function setExif(buf, name, author) {
  const img = new webpmux.Image()
  await img.load(buf)
  const json = Buffer.from(
    JSON.stringify({
      'sticker-pack-id': 'mibot',
      'sticker-pack-name': name,
      'sticker-pack-publisher': author,
    }),
    'utf8'
  )
  const head = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
    0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ])
  const exif = Buffer.concat([head, json])
  exif.writeUInt32LE(json.length, 14)
  img.exif = exif
  return img.save(null)
}

const SOUND_STICKER_FIELD = 134
const STICKER_AUDIO_FIELD = 26
const STICKER_PREMIUM_FIELD = 24
const CONTEXT_INFO_FIELD = 17
const MEDIA_DOMAIN_INFO_FIELD = 74
const hasOwn = (o, k) => o != null && o[k] != null && Object.prototype.hasOwnProperty.call(o, k)

;(function installEncode() {
  const { Message } = proto
  const { StickerMessage, AudioMessage, FutureProofMessage } = Message

  if (!('audioMessage' in StickerMessage.prototype)) {
    const encodeSticker = StickerMessage.encode.bind(StickerMessage)
    StickerMessage.encode = function encode(m, w) {
      w = encodeSticker(m, w)
      if (hasOwn(m, 'premium')) w.uint32(STICKER_PREMIUM_FIELD * 8 + 0).int32(m.premium)
      if (hasOwn(m, 'audioMessage')) {
        const audio = m.audioMessage
        AudioMessage.encode(audio, w.uint32(STICKER_AUDIO_FIELD * 8 + 2).fork())
        if (audio.mediaKey && !hasOwn(audio, 'contextInfo')) {
          w.uint32(CONTEXT_INFO_FIELD * 8 + 2).fork()
            .uint32(MEDIA_DOMAIN_INFO_FIELD * 8 + 2).fork()
            .uint32(1 * 8 + 0).int32(1)
            .uint32(2 * 8 + 2).bytes(audio.mediaKey)
            .ldelim()
            .ldelim()
        }
        w.ldelim()
      }
      return w
    }
  }

  if (!('audioStickerMessage' in Message.prototype)) {
    const encodeMessage = Message.encode.bind(Message)
    Message.encode = function encode(m, w) {
      w = encodeMessage(m, w)
      if (hasOwn(m, 'audioStickerMessage')) {
        const field = w.uint32(SOUND_STICKER_FIELD * 8 + 2)
        if (m.audioStickerMessage instanceof Uint8Array) field.bytes(m.audioStickerMessage)
        else FutureProofMessage.encode(m.audioStickerMessage, field.fork()).ldelim()
      }
      return w
    }
  }
})()

const isAnimatedWebp = (b) =>
  b.length > 16 && b.toString('ascii', 8, 12) === 'WEBP' && b.indexOf('ANIM', 12, 'ascii') !== -1

async function sendSoundSticker(sock, jid, { sticker, audio, seconds }, options = {}) {
  const upload = sock.waUploadToServer
  const [stickerContent, { audioMessage }] = await Promise.all([
    generateWAMessageContent({ sticker }, { upload }),
    prepareWAMessageMedia({ audio, mimetype: 'audio/ogg; codecs=opus' }, { upload }),
  ])
  audioMessage.seconds = Math.round(seconds)

  const built = generateWAMessageFromContent(jid, stickerContent, {
    userJid: sock.user?.id,
    quoted: options.quoted,
  })
  const { stickerMessage, messageContextInfo } = built.message
  stickerMessage.audioMessage = audioMessage
  stickerMessage.isAnimated = isAnimatedWebp(sticker)
  stickerMessage.stickerSentTs = Date.now()
  stickerMessage.isAvatar = false
  stickerMessage.isAiSticker = false
  stickerMessage.isLottie = false
  stickerMessage.premium = 0

  const content = Object.create({ stickerMessage })
  content.audioStickerMessage = { message: { stickerMessage } }
  if (messageContextInfo) content.messageContextInfo = messageContextInfo

  await sock.relayMessage(jid, content, { messageId: built.key.id })
}

async function extractAudio(buf, seconds) {
  const max = Math.min(seconds || 12, 12)
  try {
    const audio = await ffmpeg(buf, 'ogg', [
      '-vn', '-map', '0:a:0', '-af', 'aresample=48000:async=1:first_pts=0',
      '-t', String(max),
      '-c:a', 'libopus', '-b:a', '48k', '-ac', '1', '-ar', '48000',
      '-application', 'audio', '-map_metadata', '-1',
    ])
    const last = audio.lastIndexOf('OggS')
    const head = audio.indexOf('OpusHead')
    const real =
      last < 0 || head < 0
        ? null
        : Math.max(0, Number(audio.readBigUInt64LE(last + 6)) - audio.readUInt16LE(head + 10)) / 48000
    if (audio.length <= 1024 || (real !== null && real < 0.3)) return null
    return { audio, seconds: Math.max(1, Math.round(real ?? max)) }
  } catch {
    return null
  }
}

const toMp4 = (buf) =>
  ffmpeg(buf, 'mp4', [
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
  ])

function parseAnimatedWebp(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null
  let width = 0
  let height = 0
  const frames = []
  for (let p = 12; p + 8 <= buf.length; ) {
    const tag = buf.toString('ascii', p, p + 4)
    const size = buf.readUInt32LE(p + 4)
    const data = buf.subarray(p + 8, p + 8 + size)
    if (tag === 'VP8X') {
      width = data.readUIntLE(4, 3) + 1
      height = data.readUIntLE(7, 3) + 1
    } else if (tag === 'ANMF') {
      frames.push({
        x: data.readUIntLE(0, 3) * 2,
        y: data.readUIntLE(3, 3) * 2,
        w: data.readUIntLE(6, 3) + 1,
        h: data.readUIntLE(9, 3) + 1,
        ms: data.readUIntLE(12, 3),
        blend: !(data[15] & 2),
        dispose: !!(data[15] & 1),
        data: data.subarray(16),
      })
    }
    p += 8 + size + (size & 1)
  }
  return frames.length && width && height ? { width, height, frames } : null
}

function frameToWebp(f) {
  let chunks = f.data
  if (f.data.toString('latin1', 0, 4) === 'ALPH') {
    const vp8x = Buffer.alloc(18)
    vp8x.write('VP8X', 0)
    vp8x.writeUInt32LE(10, 4)
    vp8x[8] = 0x10
    vp8x.writeUIntLE(f.w - 1, 12, 3)
    vp8x.writeUIntLE(f.h - 1, 15, 3)
    chunks = Buffer.concat([vp8x, f.data])
  }
  const head = Buffer.alloc(12)
  head.write('RIFF', 0)
  head.writeUInt32LE(4 + chunks.length, 4)
  head.write('WEBP', 8)
  return Buffer.concat([head, chunks])
}

function encodeMp4(w, h, fps, produce) {
  return inQueue(async () => {
    const out = `${TMP}/${Date.now()}${Math.random().toString(36).slice(2)}.mp4`
    const p = spawn(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-framerate', String(fps),
        '-i', '-', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out],
      { stdio: ['pipe', 'ignore', 'pipe'] }
    )
    let err = ''
    p.stderr.on('data', (d) => (err += d))
    const done = new Promise((resolve, reject) => {
      p.on('error', reject)
      p.on('close', (c) => (c === 0 ? resolve() : reject(new Error('ffmpeg: ' + err.slice(-300)))))
    })
    done.catch(() => {})
    p.stdin.on('error', () => {})
    const timer = setTimeout(() => p.kill(), 300000)
    try {
      await produce(async (frame) => {
        if (!p.stdin.write(frame)) await Promise.race([once(p.stdin, 'drain'), done])
      })
      p.stdin.end()
      await done
      return await fs.readFile(out)
    } catch (e) {
      p.kill()
      throw e
    } finally {
      clearTimeout(timer)
      await fs.rm(out, { force: true }).catch(() => {})
    }
  })
}

async function webpToMp4(buf) {
  const anim = parseAnimatedWebp(buf)
  if (!anim) return toMp4(buf)
  const { width: W, height: H } = anim
  const frames = anim.frames.slice(0, 150)

  const raw = await ffmpeg(
    Buffer.concat(frames.map(frameToWebp)),
    'rgba',
    ['-autoscale', '0', '-pix_fmt', 'rgba', '-f', 'rawvideo'],
    ['-f', 'webp_pipe']
  )
  const need = frames.reduce((n, f) => n + f.w * f.h * 4, 0)
  if (raw.length !== need) throw new Error(`cuadros decodificados: ${raw.length} bytes, esperaba ${need}`)

  const tick = Math.max(20, Math.min(...frames.map((f) => f.ms || 100)))
  const fps = Math.min(50, Math.round(1000 / tick))
  const canvas = Buffer.alloc(W * H * 4)
  const flat = Buffer.alloc(W * H * 4)

  return encodeMp4(W, H, fps, async (write) => {
    let off = 0
    for (const f of frames) {
      if (f.x + f.w > W || f.y + f.h > H) throw new Error('cuadro fuera del lienzo')
      for (let y = 0; y < f.h; y++) {
        for (let x = 0; x < f.w; x++) {
          const s = off + (y * f.w + x) * 4
          const d = ((f.y + y) * W + f.x + x) * 4
          const a = raw[s + 3]
          if (!f.blend || a === 255) {
            canvas[d] = raw[s]
            canvas[d + 1] = raw[s + 1]
            canvas[d + 2] = raw[s + 2]
            canvas[d + 3] = a
          } else if (a > 0) {
            const da = canvas[d + 3]
            const oa = a + (da * (255 - a)) / 255
            for (let c = 0; c < 3; c++) canvas[d + c] = (raw[s + c] * a + (canvas[d + c] * da * (255 - a)) / 255) / oa
            canvas[d + 3] = oa
          }
        }
      }
      off += f.w * f.h * 4

      for (let i = 0; i < W * H * 4; i += 4) {
        const a = canvas[i + 3]
        flat[i] = (canvas[i] * a) / 255
        flat[i + 1] = (canvas[i + 1] * a) / 255
        flat[i + 2] = (canvas[i + 2] * a) / 255
        flat[i + 3] = 255
      }
      for (let r = Math.max(1, Math.round((f.ms || 100) / tick)); r > 0; r--) await write(Buffer.from(flat))

      if (f.dispose) {
        for (let y = 0; y < f.h; y++) canvas.fill(0, ((f.y + y) * W + f.x) * 4, ((f.y + y) * W + f.x + f.w) * 4)
      }
    }
  })
}

const FILTERS = {
  recorte:
    '[0:v:0]scale=720:720:force_original_aspect_ratio=increase,crop=720:720,setsar=1[v]',
  barras:
    '[0:v:0]scale=720:720:force_original_aspect_ratio=decrease,pad=720:720:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1[v]',
  blur:
    '[0:v:0]split[a][b];[a]scale=180:180:force_original_aspect_ratio=increase,crop=180:180,boxblur=10:2,scale=720:720[bg];[b]scale=720:720:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v]',
}

const toSquare = (buf, mode) =>
  ffmpeg(buf, 'mp4', [
    '-filter_complex', FILTERS[mode],
    '-map', '[v]', '-map', '0:a:0?',
    '-t', '300',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
    '-movflags', '+faststart',
  ])

const COMMANDS = {
  '#s': { kinds: ['image', 'video'], help: 'Manda una foto o video con #s, o responde a uno.' },
  '#s+a': { kinds: ['video'], help: 'Manda un video con audio con #s+a, o responde a uno.' },
  '#s-name': { kinds: ['sticker'], help: 'Responde a un sticker con:\n#s-name "paquete" "autor"' },
  '#toimg': { kinds: ['sticker'], help: 'Responde a un sticker con #toimg' },
  '#tomp4': { kinds: ['sticker'], help: 'Responde a un sticker animado con #tomp4' },
  '#recortar': { kinds: ['video'], help: 'Responde a un video con:\n#recortar [recorte|barras|blur]' },
}

let jobs = 0

async function handle(sock, m) {
  const jid = m.key.remoteJid
  if (!jid || jid === 'status@broadcast') return

  const ts = Number(m.messageTimestamp?.toString())
  if (ts && Date.now() / 1000 - ts > MAX_AGE_SECONDS) return

  const msg = normalizeMessageContent(m.message)
  if (!msg) return

  const raw = (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    ''
  ).trim()
  const text = raw.toLowerCase()
  const cmd = text.split(/\s+/)[0]
  if (!Object.hasOwn(COMMANDS, cmd)) return
  const rule = COMMANDS[cmd]

  const reply = (t) => sock.sendMessage(jid, { text: t }, { quoted: m })

  let target = null
  if (msg.imageMessage || msg.videoMessage || msg.stickerMessage) {
    target = { key: m.key, message: msg }
  } else {
    const ctx = msg.extendedTextMessage?.contextInfo
    const quoted = normalizeMessageContent(ctx?.quotedMessage)
    if (quoted) {
      target = {
        key: { remoteJid: jid, id: ctx.stanzaId, fromMe: false, participant: ctx.participant },
        message: quoted,
      }
    }
  }
  const kind = target?.message.stickerMessage
    ? 'sticker'
    : target?.message.videoMessage
      ? 'video'
      : target?.message.imageMessage
        ? 'image'
        : null
  if (!rule.kinds.includes(kind)) return reply(rule.help)

  let name, author, mode
  let overlay = null
  if (cmd === '#s-name') {
    const mt = raw.match(/^#s-name\s+[“"]([^“”"]+)[”"]\s+[“"]([^“”"]+)[”"]/i)
    if (!mt) return reply(rule.help)
    ;[, name, author] = mt
  } else if (cmd === '#recortar') {
    mode = text.split(/\s+/)[1] || 'recorte'
    if (!Object.hasOwn(FILTERS, mode)) return reply(rule.help)
  } else if (cmd === '#s' || cmd === '#s+a') {
    overlay =
      (raw.match(/^#s(?:\+a)?\s+["“”]([^"“”]+)["“”]/i) || raw.match(/^#s(?:\+a)?\s+([\s\S]+)/i))?.[1]?.trim() ||
      null
  }

  const info = target.message[kind + 'Message']
  const max = (cmd === '#recortar' ? 50 : 10) * 1048576
  const tooBig = () => reply(`El archivo pesa demasiado (máx. ${max / 1048576} MB).`)
  if (Number(info.fileLength?.toString()) > max) return tooBig()

  if (jobs >= MAX_JOBS) return reply('Hay muchos pedidos en proceso, intenta en un momento.')
  jobs++
  try {
    const buf = await downloadMediaMessage(target, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })
    if (buf.length > max) return await tooBig()

    switch (cmd) {
      case '#s':
      case '#s+a': {
        const withSound = cmd === '#s+a'
        if (overlay && !FONT) {
          overlay = null
          await reply('No hay fuente instalada, mando el sticker sin texto.')
        }
        const [webp, sound] = await Promise.all([
          toSticker(buf, kind === 'video', overlay, withSound ? 6 : 4),
          withSound ? extractAudio(buf, info.seconds) : null,
        ])
        const sticker = await setExif(webp, PACK, m.pushName || 'bot')
        if (sound) {
          await sendSoundSticker(sock, jid, { sticker, ...sound }, { quoted: m })
          break
        }
        if (withSound) await reply('El video no tiene audio, va como sticker normal.')
        await sock.sendMessage(jid, { sticker }, { quoted: m })
        break
      }
      case '#s-name':
        await sock.sendMessage(jid, { sticker: await setExif(buf, name, author) }, { quoted: m })
        break
      case '#toimg':
        await sock.sendMessage(jid, { image: buf }, { quoted: m })
        break
      case '#tomp4':
        await sock.sendMessage(jid, { video: await webpToMp4(buf), gifPlayback: true }, { quoted: m })
        break
      case '#recortar':
        await sock.sendMessage(jid, { video: await toSquare(buf, mode), mimetype: 'video/mp4' }, { quoted: m })
        break
    }
  } catch (e) {
    console.error(e)
    await reply('No pude procesarlo.').catch(() => {})
  } finally {
    jobs--
  }
}

let number = process.argv[2]?.replace(/\D/g, '')

async function askNumber() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  let n = ''
  while (n.length < 8 || n.length > 15) {
    n = (await rl.question('Número de WhatsApp con código de país, sin espacios (ej. 50212345678): ')).replace(/\D/g, '')
  }
  rl.close()
  return n
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('auth')
  const sock = makeWASocket({
    auth: state,
    logger,
    markOnlineOnConnect: false,
    getMessage: async () => undefined,
  })

  let pairing = false
  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !pairing) {
      pairing = true
      try {
        number ||= await askNumber()
        const code = await sock.requestPairingCode(number)
        console.log(`\nCódigo de vinculación: ${code}`)
        console.log('WhatsApp > Dispositivos vinculados > Vincular con número de teléfono\n')
      } catch (e) {
        console.error('No pude pedir el código:', e.message)
        pairing = false
      }
    }
    if (connection === 'open') console.log('Conectado')
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        console.log('Sesión cerrada. Borra la carpeta auth y vuelve a vincular.')
        process.exit(2)
      }
      if (code === DisconnectReason.connectionReplaced) {
        console.log('Se abrió otra sesión con este número. Ciérrala y reinicia el bot.')
        process.exit(2)
      }
      setTimeout(start, 3000)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const m of messages) {
      try {
        await handle(sock, m)
      } catch (e) {
        console.error(e)
      }
    }
  })
}

process.on('unhandledRejection', (e) => console.error('Error no controlado:', e))

try {
  await run('ffmpeg', ['-version'])
} catch {
  console.error('ffmpeg no está instalado. En Termux: pkg install ffmpeg')
  process.exit(2)
}
await fs.mkdir(TMP, { recursive: true })
start()
