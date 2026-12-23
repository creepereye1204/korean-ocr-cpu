const $ = id => document.getElementById(id)
const canvas = $('canvas')
const ctx = canvas.getContext('2d', {willReadFrequently:true})
const worker = new Worker('./worker.js', {type:'module'})
let ready = false, busy = false, loaded = false, rect, anchor, version = 0
let text = ''

function refresh() {
  $('run').disabled = !ready || !loaded || busy
  $('reset').disabled = !rect || busy
  $('copy').disabled = !text.trim() || busy
  for (const id of ['open','sample','auto']) $(id).disabled = busy
}

function report(message = '') {
  $('error').textContent = message
}

function clear() {
  $('results').replaceChildren()
  $('boxes').replaceChildren()
  text = ''
  $('status').textContent = '인식하기를 누르면 줄별 글자와 확신도가 표시됩니다.'
  refresh()
}

function positionBox(box, area) {
  Object.assign(box.style, {
    left:100*area.x/canvas.width+'%', top:100*area.y/canvas.height+'%',
    width:100*area.width/canvas.width+'%', height:100*area.height/canvas.height+'%'
  })
}

function select(area) {
  rect = area
  const box = $('selection')
  box.hidden = !rect
  if (rect) positionBox(box,rect)
  clear()
}

async function openImage(file) {
  if (busy || !file) return
  const id = ++version
  report()
  try {
    const image = await createImageBitmap(file)
    if (version !== id || busy) return image.close()
    canvas.width = image.width
    canvas.height = image.height
    ctx.drawImage(image, 0, 0)
    image.close()
    loaded = true
    $('empty').hidden = true
    $('preview').hidden = $('guide').hidden = false
    select(null)
  } catch {
    report('이미지를 열 수 없습니다. PNG 또는 JPEG 파일을 선택하세요.')
  }
}
$('open').onclick = () => $('file').click()
$('file').onchange = e => {
  openImage(e.target.files[0])
  e.target.value = ''
}
$('sample').onclick = async () => {
  try {
    const response = await fetch('./sample.png')
    if (!response.ok) throw Error()
    await openImage(await response.blob())
  } catch { report('예제 이미지를 불러오지 못했습니다.') }
}
document.ondragover = e => {
  e.preventDefault()
  $('drop').classList.add('over')
}
document.ondragleave = () => $('drop').classList.remove('over')
document.ondrop = e => {
  e.preventDefault()
  document.ondragleave()
  openImage(e.dataTransfer.files[0])
}
document.onpaste = e => openImage(e.clipboardData.files[0])
$('reset').onclick = () => select(null)
$('auto').onchange = clear

const clamp = (n,min,max) => Math.max(min,Math.min(max,n))
function point(e) {
  const box = canvas.getBoundingClientRect()
  return [clamp(Math.round((e.clientX-box.left)*canvas.width/box.width),0,canvas.width),
          clamp(Math.round((e.clientY-box.top)*canvas.height/box.height),0,canvas.height)]
}
canvas.onpointerdown = e => {
  if (busy || !e.isPrimary) return
  canvas.setPointerCapture(e.pointerId)
  anchor = point(e)
}
canvas.onpointermove = e => {
  if (!anchor || !e.isPrimary || busy) return
  const [a,b] = anchor, [x,y] = point(e)
  if (a !== x && b !== y)
    select({x:Math.min(a,x),y:Math.min(b,y),width:Math.abs(a-x),height:Math.abs(b-y)})
}
canvas.onlostpointercapture = () => { anchor = null }
canvas.onkeydown = e => {
  if (busy) return
  if (e.key === 'Escape') return select(null)
  if (!e.key.startsWith('Arrow')) return
  e.preventDefault()
  const r = rect || {x:0,y:0,width:canvas.width,height:canvas.height}
  const horizontal = ['ArrowLeft','ArrowRight'].includes(e.key)
  const pos = horizontal ? 'x' : 'y', size = horizontal ? 'width' : 'height'
  const delta = (['ArrowLeft','ArrowUp'].includes(e.key) ? -1 : 1) * (e.altKey ? 1 : 5)
  if (e.shiftKey) r[size] = clamp(r[size]+delta,1,canvas[size]-r[pos])
  else r[pos] = clamp(r[pos]+delta,0,canvas[size]-r[size])
  select(r)
}

$('run').onclick = () => {
  report()
  try {
    const image = ctx.getImageData(0,0,canvas.width,canvas.height)
    busy = true
    clear()
    $('status').textContent = $('auto').checked ? '글자 위치를 찾고 있습니다…' : '글자를 읽고 있습니다…'
    worker.postMessage({image, rect, auto:$('auto').checked}, [image.data.buffer])
  } catch (error) { fail(error.message) }
}
function fail(message) {
  busy = false
  if (!ready) $('model').textContent = '모델 준비 실패'
  $('status').textContent = '처리를 완료하지 못했습니다.'
  report(message || '페이지를 새로고침해 다시 시도하세요.')
  refresh()
}
worker.onerror = e => fail(e.message)
worker.onmessage = ({data}) => {
  if (data.error) return fail(data.error)
  if ('progress' in data) {
    $('model').textContent = '모델 로딩 ' + (data.progress == null ? data.size+' B' : data.progress+'%')
    return
  }
  if (data.boxes) {
    const boxes = data.boxes.map(area => {
      const box = document.createElement('div')
      positionBox(box,area)
      return box
    })
    $('boxes').replaceChildren(...boxes)
    return
  }
  if ('done' in data) {
    $('status').textContent = `글자를 읽고 있습니다… ${data.done}/${data.total}줄`
    return
  }
  if (data.ready) {
    ready = true
    $('model').textContent = '모델 준비 완료'
  } else {
    busy = false
    text = data.text
    $('status').textContent = text.trim() ? `${data.results.length}줄 · ${data.ms} ms · 오른쪽은 확신도입니다.`
      : '글자를 찾지 못했습니다. 한 줄을 선택하고 자동 분리를 꺼 보세요.'
    for (const row of data.results) {
      const li = document.createElement('li')
      const score = document.createElement('span')
      score.textContent = (100*row.score).toFixed(1)+'%'
      li.append(document.createTextNode(row.text),score)
      $('results').append(li)
    }
  }
  refresh()
}
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(text)
    $('status').textContent = '전체 글자를 복사했습니다.'
  } catch { report('복사 권한이 없습니다. 결과를 선택해 직접 복사하세요.') }
}
worker.postMessage({})
