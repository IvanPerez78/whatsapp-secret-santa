import { createCanvas, loadImage } from '@napi-rs/canvas'
import { fileURLToPath } from 'node:url'
import whatsapp from 'whatsapp-web.js'

let background
const width = 670
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function wrap(ctx, text) {
  const lines = []
  let line = ''
  for (const word of text.split(' ')) {
    const next = line ? line + ' ' + word : word
    if (ctx.measureText(next).width <= width) {
      line = next
      continue
    }
    if (line) lines.push(line)
    line = ''
    // Split long links without cutting an emoji or combined character in half.
    for (const {segment} of graphemes.segment(word)) {
      if (line && ctx.measureText(line + segment).width > width) {
        lines.push(line)
        line = ''
      }
      line += segment
    }
  }
  return [...lines, line]
}

function layout(ctx, text, font, maxSize, height) {
  for (let size = maxSize; size >= 2; size -= 2) {
    ctx.font = font(size)
    const lines = wrap(ctx, text)
    const step = size * 1.22
    if (lines.length * step <= height) {
      return { lines, step, font: ctx.font, height: lines.length * step }
    }
  }
  throw new Error('Card text did not fit')
}

export async function renderCard(name, wishlist) {
  background ??= loadImage(fileURLToPath(new URL('./christmas.png', import.meta.url)))
  const canvas = createCanvas(1024, 1024)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(await background, 0, 0, 1024, 1024)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const person = layout(ctx, name.trim().replace(/\s+/gu, ' '),
    size => `bold ${size}px "Noto Serif", Georgia, serif`, 80, 130)
  const gifts = layout(ctx, wishlist?.trim().replace(/\s*\n\s*/gu, ' • ').replace(/\s+/gu, ' ') || 'Suprise me',
    size => `${size}px "Noto Sans", Arial, sans-serif`, 36, 350 - person.height)
  let y = 512 - (person.height + gifts.height + 144) / 2
  function block({font, lines, step}, color) {
    ctx.fillStyle = color
    ctx.font = font
    for (const line of lines) {
      ctx.fillText(line, 512, y + step / 2, width)
      y += step
    }
  }
  block({font: 'italic 46px "Noto Serif", Georgia, serif', lines: ['Your secret santa is'], step: 64}, '#145043')
  block(person, '#a32534')
  y += 24
  block({font: 'bold 30px "Noto Serif", Georgia, serif', lines: ['Wishlist'], step: 56}, '#145043')
  block(gifts, '#34342b')
  const jpeg = await canvas.encode('jpeg', 92)
  return new whatsapp.MessageMedia('image/jpeg', jpeg.toString('base64'), 'christmas.jpg')
}
