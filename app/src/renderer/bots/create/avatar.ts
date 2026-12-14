// The wizard's avatar: a picked image as is, or the chosen colour as a one-letter PNG (the app stores avatars as images).

/** A 256px round-friendly square PNG with the initial on the colour; null where no canvas exists (tests). */
export function colorAvatar(color: string, letter: string, px = 256): string | null {
  const canvas = document.createElement('canvas')
  canvas.width = px
  canvas.height = px
  let ctx: CanvasRenderingContext2D | null = null
  try {
    ctx = canvas.getContext('2d')
  } catch {
    return null
  }
  if (!ctx) return null
  ctx.fillStyle = color
  ctx.fillRect(0, 0, px, px)
  ctx.fillStyle = '#ffffff'
  ctx.font = `600 ${Math.round(px * 0.42)}px system-ui, sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText((letter || '?').slice(0, 1).toUpperCase(), px / 2, px / 2 + px * 0.02)
  try {
    return canvas.toDataURL('image/png')
  } catch {
    return null
  }
}
