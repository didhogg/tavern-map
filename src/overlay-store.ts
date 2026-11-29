/**
 * Overlay storage: a separate IndexedDB database so the layer-map database needs no
 * migration. `overlays` holds the settings; `files` holds a file layer's original file
 * byte for byte. Online layers store settings only.
 *
 * Export reuses the Tavern Map backup container:
 *   manifest.json  { format: "tavern-map-backup", version: 1, data: "overlay.json", personal: "personal.json" }
 *   overlay.json   the OverlaySpec
 *   personal.json  { notes: { "<key without overlay:<id>: prefix>": text } }
 *   tavern-map-files/<original file>   file layers only
 */
import { BACKUP_FORMAT } from './layer-backup'
import { readZip, writeZip, type ZipEntry } from './layer-zip'
import { globalNoteEntries, setGlobalNote } from './notes-store'
import { overlayNotePrefix, type OverlaySpec } from './overlay-types'
import type { LookupPreset } from './retrieval-types'

const DB_NAME = 'tavern-map-overlay'
const DB_VERSION = 3
const SPEC_STORE = 'overlays'
const FILE_STORE = 'files'
/** Field settings remembered per set of columns (key: columnSignature). */
const TEMPLATE_STORE = 'templates'
/** Lookup presets (0.16.0): the user's own ones and edited copies of built-ins. */
const PRESET_STORE = 'presets'
export const OVERLAY_DATA_FILE = 'overlay.json'
const PERSONAL_FILE = 'personal.json'
const FILE_DIR = 'tavern-map-files/'

let databasePromise: Promise<IDBDatabase> | null = null

function openDatabase(): Promise<IDBDatabase> {
  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(SPEC_STORE)) db.createObjectStore(SPEC_STORE, { keyPath: 'id' })
        if (!db.objectStoreNames.contains(FILE_STORE)) db.createObjectStore(FILE_STORE)
        if (!db.objectStoreNames.contains(TEMPLATE_STORE)) db.createObjectStore(TEMPLATE_STORE)
        if (!db.objectStoreNames.contains(PRESET_STORE)) db.createObjectStore(PRESET_STORE, { keyPath: 'id' })
      }
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => {
          db.close()
          databasePromise = null
        }
        resolve(db)
      }
      request.onerror = () => reject(request.error ?? new Error('Overlay IndexedDB open failed'))
    })
  }
  return databasePromise
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Overlay IndexedDB request failed'))
  })
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error ?? new Error('Overlay IndexedDB transaction failed'))
    transaction.onabort = () => reject(transaction.error ?? new Error('Overlay IndexedDB transaction aborted'))
  })
}

export async function listOverlays(): Promise<OverlaySpec[]> {
  const db = await openDatabase()
  const specs = await requestResult(db.transaction(SPEC_STORE).objectStore(SPEC_STORE).getAll() as IDBRequest<OverlaySpec[]>)
  return specs.sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)
}

export async function saveOverlay(spec: OverlaySpec, file?: Blob): Promise<void> {
  const db = await openDatabase()
  const transaction = db.transaction([SPEC_STORE, FILE_STORE], 'readwrite')
  transaction.objectStore(SPEC_STORE).put(spec)
  if (file) transaction.objectStore(FILE_STORE).put(file, spec.id)
  await transactionDone(transaction)
}

export async function saveOverlays(specs: OverlaySpec[]): Promise<void> {
  const db = await openDatabase()
  const transaction = db.transaction(SPEC_STORE, 'readwrite')
  for (const spec of specs) transaction.objectStore(SPEC_STORE).put(spec)
  await transactionDone(transaction)
}

export async function getOverlayFile(id: string): Promise<Blob | undefined> {
  const db = await openDatabase()
  return requestResult(db.transaction(FILE_STORE).objectStore(FILE_STORE).get(id) as IDBRequest<Blob | undefined>)
}

/** Removes the settings and the stored file. Notes stay, as with deleted map packages. */
export async function deleteOverlay(id: string): Promise<void> {
  const db = await openDatabase()
  const transaction = db.transaction([SPEC_STORE, FILE_STORE], 'readwrite')
  transaction.objectStore(SPEC_STORE).delete(id)
  transaction.objectStore(FILE_STORE).delete(id)
  await transactionDone(transaction)
}

export type FieldTemplate = Pick<OverlaySpec, 'fieldMeta' | 'titleColumns' | 'fields'>

export async function getFieldTemplate(signature: string): Promise<FieldTemplate | undefined> {
  const db = await openDatabase()
  return requestResult(db.transaction(TEMPLATE_STORE).objectStore(TEMPLATE_STORE).get(signature) as IDBRequest<FieldTemplate | undefined>)
}

export async function saveFieldTemplate(signature: string, template: FieldTemplate): Promise<void> {
  const db = await openDatabase()
  const transaction = db.transaction(TEMPLATE_STORE, 'readwrite')
  transaction.objectStore(TEMPLATE_STORE).put(template, signature)
  await transactionDone(transaction)
}

export async function listStoredPresets(): Promise<LookupPreset[]> {
  const db = await openDatabase()
  return requestResult(db.transaction(PRESET_STORE).objectStore(PRESET_STORE).getAll() as IDBRequest<LookupPreset[]>)
}

export async function saveStoredPreset(preset: LookupPreset): Promise<void> {
  const db = await openDatabase()
  const transaction = db.transaction(PRESET_STORE, 'readwrite')
  transaction.objectStore(PRESET_STORE).put(preset)
  await transactionDone(transaction)
}

/** Deletes a user preset, or the edited copy of a built-in (= reset to default). */
export async function deleteStoredPreset(id: string): Promise<void> {
  const db = await openDatabase()
  const transaction = db.transaction(PRESET_STORE, 'readwrite')
  transaction.objectStore(PRESET_STORE).delete(id)
  await transactionDone(transaction)
}

const jsonBlob = (value: unknown) => new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' })

export function overlayNotes(id: string): Record<string, string> {
  const prefix = overlayNotePrefix(id)
  const notes: Record<string, string> = {}
  for (const [key, text] of globalNoteEntries(prefix)) notes[key.slice(prefix.length)] = text
  return notes
}

export async function exportOverlay(spec: OverlaySpec, file?: Blob): Promise<Blob> {
  const notes = overlayNotes(spec.id)
  const files = [
    {
      path: 'manifest.json',
      blob: jsonBlob({
        format: BACKUP_FORMAT,
        version: 1,
        name: spec.name,
        exportedAt: new Date().toISOString(),
        parts: Object.keys(notes).length ? ['notes'] : [],
        data: OVERLAY_DATA_FILE,
        personal: PERSONAL_FILE,
      }),
    },
    { path: OVERLAY_DATA_FILE, blob: jsonBlob(spec) },
    { path: PERSONAL_FILE, blob: jsonBlob({ notes }) },
  ]
  if (spec.source.kind === 'file' && file) files.push({ path: `${FILE_DIR}${spec.source.fileName}`, blob: file })
  return writeZip(files)
}

export type OverlayBackup = { spec: OverlaySpec; file?: Blob; notes: Record<string, string> }

/** True when the archive's manifest names overlay.json as its data file. */
export async function isOverlayBackup(entries: ZipEntry[]): Promise<boolean> {
  const manifest = entries.find((entry) => entry.path === 'manifest.json')
  if (!manifest) return false
  try {
    const value = JSON.parse(await manifest.blob.text()) as { format?: string; data?: string }
    return value.format === BACKUP_FORMAT && value.data === OVERLAY_DATA_FILE
  } catch {
    return false
  }
}

export async function readOverlayBackup(zip: Blob): Promise<OverlayBackup> {
  const entries = await readZip(zip, { shouldRead: () => true })
  if (!(await isOverlayBackup(entries))) throw new Error('这不是叠加层备份包（manifest 里的 data 不是 overlay.json）')
  const byPath = new Map(entries.map((entry) => [entry.path, entry]))
  const spec = JSON.parse(await byPath.get(OVERLAY_DATA_FILE)!.blob.text()) as OverlaySpec
  const personal = byPath.get(PERSONAL_FILE)
  const notes = personal ? ((JSON.parse(await personal.blob.text()) as { notes?: Record<string, string> }).notes ?? {}) : {}
  let file: Blob | undefined
  if (spec.source.kind === 'file') {
    const entry = byPath.get(`${FILE_DIR}${spec.source.fileName}`)
    if (!entry) throw new Error(`备份包里缺少原文件 ${spec.source.fileName}`)
    file = entry.blob
  }
  return { spec, file, notes }
}

/** Restore notes under the (possibly new) layer id. Existing notes win unless `overwrite`. */
export function restoreOverlayNotes(id: string, notes: Record<string, string>, existing: (key: string) => string | undefined, overwrite = false): number {
  let count = 0
  for (const [suffix, text] of Object.entries(notes)) {
    const key = `${overlayNotePrefix(id)}${suffix}`
    if (!overwrite && existing(key)) continue
    setGlobalNote(key, text)
    count += 1
  }
  return count
}
