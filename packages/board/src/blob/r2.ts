import type { BlobStore } from '../server/blob.ts'

/** What `r2()` needs of an R2 bucket binding. */
export type R2Files = {
  put(key: string, data: Uint8Array, options: { httpMetadata: { contentType: string } }): Promise<unknown>
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; httpMetadata?: { contentType?: string } } | null>
}

/** A board's attachments in an R2 bucket. Uploads go through the board, up to 4 MB each. */
export function r2(bucket: R2Files, options: { prefix?: string } = {}): BlobStore {
  const at = (key: string) => `${options.prefix ?? ''}${key}`
  return {
    async put(key, data, contentType) {
      await bucket.put(at(key), data, { httpMetadata: { contentType } })
    },
    async get(key) {
      const found = await bucket.get(at(key))
      return found && { data: found.body, contentType: found.httpMetadata?.contentType ?? 'application/octet-stream' }
    },
  }
}
