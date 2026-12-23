import * as ort from './ort/ort.wasm.min.mjs'
import {rgb, preprocess, detectorInput, detectorBoxes, decode, fixNumberSpaces, copyText} from './ocr.js'

ort.env.wasm.numThreads = 1
ort.env.wasm.wasmPaths = new URL('./ort/', import.meta.url).href

async function fetchFile(path) {
  const response = await fetch(path)
  if (!response.ok) throw Error(`${path} 파일을 열 수 없습니다 (${response.status}).`)
  return response
}

async function load() {
  const chars = await (await fetchFile('./model/dict.json')).json()
  const responses = await Promise.all(['det','rec'].map(name => fetchFile(`./model/${name}.onnx`)))
  const lengths = responses.map(r => Number(r.headers.get('content-length')))
  const total = lengths.every(n => n>0) ? lengths[0]+lengths[1] : 0
  let size = 0
  const sessions = []
  for (const response of responses) {
    const reader = response.body.getReader()
    const chunks = []
    while (true) {
      const {value,done} = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.length
      postMessage({progress:total ? Math.min(100,Math.floor(size/total*100)) : null, size})
    }
    const bytes = await new Blob(chunks).arrayBuffer()
    sessions.push(await ort.InferenceSession.create(new Uint8Array(bytes),
      {executionProviders:['wasm'], logSeverityLevel:3}))
  }
  return {chars, detector:sessions[0], recognizer:sessions[1]}
}

async function run(session, input) {
  const tensor = new ort.Tensor('float32', input.data, input.dims)
  const output = await session.run({[session.inputNames[0]]:tensor})
  return output[session.outputNames[0]]
}

let model
onmessage = async ({data}) => {
  try {
    model ??= await load()
    if (!data.image) return postMessage({ready:true})
    const start = performance.now()
    const image = rgb(data.image)
    const {detector, recognizer, chars} = model
    let lines = [data.rect ?? undefined]
    if (data.auto) {
      const input = detectorInput(image, data.rect)
      lines = detectorBoxes(await run(detector,input), input)
      postMessage({boxes:lines, detectionMs:Math.round(performance.now()-start)})
    }
    const results = []
    postMessage({done:0,total:lines.length})
    for (const line of lines) {
      const output = await run(recognizer, preprocess(image, line))
      const {text,score} = decode(output, chars)
      results.push({text:fixNumberSpaces(text), score, row:line?.row ?? 0})
      postMessage({done:results.length,total:lines.length})
    }
    postMessage({results, text:copyText(results), ms:Math.round(performance.now()-start)})
  } catch (error) {
    postMessage({error:error.message})
  }
}
