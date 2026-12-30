/** Shared RAGFlow configuration, credential, and HTTP helpers. */

export async function readKey(_ctx, ref = 'RAGFLOW_API_KEY') {
  const key = String(process.env[ref || 'RAGFLOW_API_KEY'] || process.env.RAGFLOW_API_KEY || '').trim();
  if (!key) {
    throw Object.assign(new Error(`RAGFlow API key env "${ref || 'RAGFLOW_API_KEY'}" is not configured`), { code: 'E_AUTH_MISSING' });
  }
  return key;
}

/** Volatile config fields are getter objects; plain fields are values. */
function read(value) {
  return value && typeof value.get === 'function' ? value.get() : value
}

function num(value, fallback) {
  const n = Number(read(value))
  return Number.isFinite(n) ? n : fallback
}

export function current(config) {
  return {
    baseUrl: String(read(config.baseUrl) || 'http://127.0.0.1:9380'),
    dataset: String(read(config.dataset) || ''),
    topK: num(config.topK, 5),
    includeFull: Boolean(read(config.includeFull)),
    similarityThreshold: num(config.similarityThreshold, 0.2),
    keywordsSimilarityWeight: num(config.keywordsSimilarityWeight, 0.7),
    rerankId: String(read(config.rerankId) || ''),
    apiKeyRef: String(read(config.apiKeyRef) || 'RAGFLOW_API_KEY'),
  }
}

export async function call(config, key, path, init = {}) {
  const base = String(config.baseUrl || 'http://127.0.0.1:9380').replace(/\/+$/, '')
  const res = await fetch(base + path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
      ...(init.headers || {}),
    },
  })
  const text = await res.text()
  let data
  try { data = JSON.parse(text) } catch { data = { raw: text } }
  if (!res.ok || (data && data.code !== undefined && data.code !== 0)) {
    const rawMsg = (data && data.message) || text.slice(0, 200);
    const safeMsg = key ? String(rawMsg).split(key).join('[REDACTED]') : String(rawMsg);
    const err = new Error(`RAGFlow ${res.status}: ${safeMsg}`);
    err.status = res.status;
    err.code = (data && data.code !== undefined && data.code !== 0) ? data.code : `HTTP_${res.status}`;
    throw err;
  }
  return data && data.data !== undefined ? data.data : data
}

export async function findDataset(config, key, name) {
  const data = await call(config, key, '/api/v1/datasets', { method: 'GET' })
  const list = Array.isArray(data) ? data : (data.datasets || [])
  const hit = list.find((d) => d.name === name || d.id === name)
  if (!hit) throw new Error(`找不到数据集：${name}`)
  return hit
}

export async function findDatasetIfExists({ config, key, name, signal }) {
  const data = await call(config, key, '/api/v1/datasets', { method: 'GET', signal })
  const list = Array.isArray(data) ? data : (data.datasets || [])
  const hit = list.find(dataset => dataset.name === name || dataset.id === name)
  return hit || null
}

export async function listDocuments({ config, key, datasetId, page = 1, pageSize = 100, signal }) {
  const data = await call(
    config,
    key,
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/documents?page=${page}&page_size=${pageSize}`,
    { method: 'GET', signal },
  )
  const docs = (data && Array.isArray(data.docs)) ? data.docs : []
  const total = data && data.total !== undefined ? Number(data.total) : docs.length
  return { docs, total }
}

export async function findOrCreateDataset({ config, key, name, description, signal }) {
  const data = await call(config, key, '/api/v1/datasets', { method: 'GET', signal })
  const list = Array.isArray(data) ? data : (data.datasets || [])
  const existing = list.find(dataset => dataset.name === name || dataset.id === name)
  if (existing) return existing
  return call(config, key, '/api/v1/datasets', {
    method: 'POST',
    body: JSON.stringify({ name, description, parse_type: 1, parser_id: 'general' }),
    signal,
  })
}

export async function uploadDocument({ config, key, datasetId, filename, content, signal }) {
  const base = String(config.baseUrl || 'http://127.0.0.1:9380').replace(/\/+$/, '')
  const body = new FormData()
  body.append('file', new Blob([content], { type: 'text/plain' }), filename)
  const res = await fetch(`${base}/api/v1/datasets/${encodeURIComponent(datasetId)}/documents`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body,
    signal,
  })
  const text = await res.text()
  let data
  try { data = JSON.parse(text) } catch { data = { raw: text } }
  if (!res.ok || (data && data.code !== undefined && data.code !== 0)) {
    {
      const safeMsg = key ? String((data && data.message) || text.slice(0, 200)).split(key).join('[REDACTED]') : String((data && data.message) || text.slice(0, 200));
      const err = new Error(`RAGFlow ${res.status}: ${safeMsg}`);
      err.status = res.status;
      err.code = (data && data.code !== undefined && data.code !== 0) ? data.code : `HTTP_${res.status}`;
      throw err;
    }
  }
  const payload = data && data.data !== undefined ? data.data : data
  const document = Array.isArray(payload) ? payload[0] : payload
  if (!document || !document.id) throw new Error('RAGFlow upload returned no document ID')
  return document
}

export async function updateDocumentMetadata({ config, key, datasetId, documentId, metaFields, signal }) {
  await call(config, key, `/api/v1/datasets/${encodeURIComponent(datasetId)}/metadata/update`, {
    method: 'POST',
    body: JSON.stringify({
      selector: { document_ids: [documentId] },
      updates: Object.entries(metaFields).map(([key, value]) => ({ key, value })),
    }),
    signal,
  })
}

export async function parseDocuments({ config, key, datasetId, documentIds, signal }) {
  await call(config, key, `/api/v1/datasets/${encodeURIComponent(datasetId)}/chunks`, {
    method: 'POST',
    body: JSON.stringify({ document_ids: documentIds }),
    signal,
  })
}

export async function downloadDocument({ config, key, datasetId, documentId, signal }) {
  const base = String(config.baseUrl || 'http://127.0.0.1:9380').replace(/\/+$/, '')
  const res = await fetch(`${base}/api/v1/datasets/${encodeURIComponent(datasetId)}/documents/${encodeURIComponent(documentId)}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${key}` },
    signal,
  })
  const text = await res.text()
  if (!res.ok) {
    let data
    try { data = JSON.parse(text) } catch { data = { raw: text } }
    {
      const safeMsg = key ? String((data && data.message) || text.slice(0, 200)).split(key).join('[REDACTED]') : String((data && data.message) || text.slice(0, 200));
      const err = new Error(`RAGFlow ${res.status}: ${safeMsg}`);
      err.status = res.status;
      err.code = (data && data.code !== undefined && data.code !== 0) ? data.code : `HTTP_${res.status}`;
      throw err;
    }
  }
  return text
}

export async function search(config, key, query, topK, includeFull, dataset, similarityThreshold, keywordWeight) {
  const ds = await findDataset(config, key, dataset || config.dataset)
  const body = {
    question: query,
    dataset_ids: [ds.id],
    page_size: Math.max(topK * 4, 20),
    similarity_threshold: similarityThreshold,
    keywords_similarity_weight: keywordWeight,
    keyword: false,
    ...(config.rerankId ? { rerank_id: config.rerankId } : {}),
  }
  const data = await call(config, key, '/api/v1/retrieval', { method: 'POST', body: JSON.stringify(body) })
  const chunks = data.chunks || []
  const rows = []
  for (const c of chunks) {
    const doc = c.document_keyword || c.document_name || ''
    if (!includeFull && doc.startsWith('full-context')) continue
    const content = String(c.content || '').trim()
    if (!content) continue
    const documentId = c.document_id || c.doc_id || ''
    const datasetId = c.dataset_id || c.kb_id || ds.id
    rows.push(`## ${doc} document_id=${documentId} dataset_id=${datasetId} similarity=${c.similarity}\n${content.slice(0, 1500)}`)
    if (rows.length >= topK) break
  }
  return rows.length ? rows.join('\n\n') : '没有检索到结果'
}
