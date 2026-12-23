// Pixel buffers are interleaved RGB or RGBA, with integer source rectangles.
export function rgb({data, width, height}) {
  if (data.length === width * height * 3) return {data, width, height}
  const pixels = new Uint8Array(width * height * 3)
  for (let i = 0, j = 0; i < data.length; i += 4) {
    for (let c = 0; c < 3; c++)
      pixels[j++] = 255 - Math.round((255 - data[i+c]) * data[i+3] / 255)
  }
  return {data: pixels, width, height}
}

function axis(src, dst, stride, offset) {
  return Array.from({length: dst}, (_, i) => {
    const pos = Math.fround((i + .5) * (src / dst) - .5)
    const base = Math.floor(pos)
    const index = n => (offset + Math.max(0, Math.min(src - 1, n))) * stride
    const weight = (pos-base)*2048
    const rounded = Math.round(weight)
    // cvRound uses ties-to-even.
    const even = rounded-weight === .5 ? rounded & ~1 : rounded
    return [index(base), index(base+1), even]
  })
}

export function preprocess(image, rect = {x:0, y:0, ...image}) {
  const ratio = rect.width / rect.height
  const W = Math.min(3200, Math.floor(48 * Math.max(320/48, ratio)))
  const w = Math.min(W, Math.ceil(48 * ratio))
  return resize(image, rect, w, 48, W, 48, recognition)
}

function normalization(mean, std) {
  return mean.map((m,c) => Float32Array.from({length:256}, (_,p) =>
    (Math.fround(p/255)-m)/std[c]))
}
const recognition = normalization([.5,.5,.5], [.5,.5,.5])
const detection = normalization([.485,.456,.406], [.229,.224,.225])

function resize(image, rect, w, h, W, H, table) {
  const {data, width} = rgb(image)
  const xs = axis(rect.width, w, 3, rect.x)
  const ys = axis(rect.height, h, width*3, rect.y)
  const values = new Float32Array(3 * H * W)
  if (table === detection && (w !== W || h !== H)) {
    for (let c = 0; c < 3; c++) values.fill(table[c][255], c*W*H, (c+1)*W*H)
  }
  // OpenCV's 8-bit INTER_LINEAR uses 11-bit coefficients and staged rounding.
  for (let y = 0; y < h; y++) {
    const [top, bottom, b] = ys[y]
    for (let x = 0; x < w; x++) {
      const [left, right, a] = xs[x]
      for (let c = 0; c < 3; c++) {
        const u = (data[top+left+c]*(2048-a) + data[top+right+c]*a) >> 4
        const v = (data[bottom+left+c]*(2048-a) + data[bottom+right+c]*a) >> 4
        const pixel = (((u*(2048-b)) >> 16) + ((v*b) >> 16) + 2) >> 2
        values[((2-c)*H+y)*W+x] = table[2-c][pixel]
      }
    }
  }
  return {data:values, dims:[1, 3, H, W]}
}

// Match the entire chain so a malformed group cannot leave a valid-looking suffix.
export function fixNumberSpaces(text) {
  return text.replace(/[0-9]+(?:, *[0-9]+)*/g, number =>
    /^[0-9]{1,3}(?:, *[0-9]{3})+$/.test(number) ? number.replaceAll(' ', '') : number)
}

export function decode({data, dims}, chars) {
  const n = dims[2]
  if (n !== chars.length) throw Error('문자 사전 크기가 모델과 다릅니다.')
  let text = '', last = 0, sum = 0, count = 0
  for (let i = 0; i < data.length; i += n) {
    let id = 0
    for (let j = 1; j < n; j++) if (data[i+j] > data[i+id]) id = j
    if (id && id !== last) {
      text += chars[id]
      sum += data[i+id]
      count++
    }
    last = id
  }
  return {text, score: count ? sum/count : 0}
}

export const DET_LIMIT = 1280

export function detectorInput(image, rect, limit = DET_LIMIT) {
  const area = rect ?? {x:0,y:0,width:image.width,height:image.height}
  const scale = Math.min(1, limit/Math.max(area.width,area.height))
  const w = Math.max(1, Math.round(area.width*scale))
  const h = Math.max(1, Math.round(area.height*scale))
  // Pad to the network stride instead of stretching small selections.
  const input = resize(image, area, w, h, Math.ceil(w/32)*32, Math.ceil(h/32)*32, detection)
  return {...input, area, w, h}
}

export function orderBoxes(boxes) {
  const rows = []
  for (const box of boxes.sort((a,b) => a.y-b.y)) {
    const last = rows.at(-1)
    const bottom = box.y+box.height
    if (last && Math.min(last.bottom,bottom)-box.y >= .5*Math.min(last.height,box.height)) {
      last.boxes.push(box)
    } else {
      rows.push({bottom, height:box.height, boxes:[box]})
    }
  }
  return rows.flatMap(({boxes},row) =>
    boxes.sort((a,b) => a.x-b.x).map(box => ({...box,row})))
}

export function detectorBoxes({data, dims}, {area, w, h}) {
  const stride = dims[3]
  const mask = new Uint8Array(data.length)
  const queue = new Int32Array(w*h)
  for (let y=0; y<h; y++) {
    const end = y*stride+w
    for (let i=y*stride; i<end; i++) mask[i] = data[i] > .3
  }
  const boxes = []
  for (let seed=0; seed<h*stride && boxes.length<1000; seed++) {
    if (!mask[seed]) continue
    queue[0] = seed
    mask[seed] = 0
    let count=1, sum=0, left=w, right=0, top=h, bottom=0
    for (let j=0; j<count; j++) {
      const i=queue[j], x=i%stride, y=(i/stride)|0
      left=Math.min(left,x)
      right=Math.max(right,x)
      top=Math.min(top,y)
      bottom=Math.max(bottom,y)
      sum+=data[i]
      for (let ny=Math.max(0,y-1); ny<=Math.min(h-1,y+1); ny++) {
        const end=ny*stride+Math.min(w-1,x+1)
        for (let k=ny*stride+Math.max(0,x-1); k<=end; k++) {
          if (!mask[k]) continue
          mask[k]=0
          queue[count++]=k
        }
      }
    }
    const bw=right-left+1, bh=bottom-top+1
    if (sum/count < .6 || Math.min(bw,bh)<3) continue
    const pad=bw*bh*1.5/(2*(bw+bh))
    const x=Math.max(0,Math.floor((left-pad)*area.width/w))
    const y=Math.max(0,Math.floor((top-pad)*area.height/h))
    const width=Math.min(area.width,Math.ceil((right+1+pad)*area.width/w))-x
    const height=Math.min(area.height,Math.ceil((bottom+1+pad)*area.height/h))-y
    if (height>1.5*width || Math.min(width,height)<5) continue
    boxes.push({x:area.x+x,y:area.y+y,width,height})
  }
  return orderBoxes(boxes)
}

export function copyText(results) {
  return results.map(({text,row},i) =>
    (i === 0 ? '' : row === results[i-1].row ? '  ' : '\n') + text).join('')
}
