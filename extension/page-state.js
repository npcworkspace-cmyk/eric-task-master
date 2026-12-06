export async function capturePageState() {
  const MAX_INDEXED_DB_RECORDS = 50_000;
  const MAX_SERIALIZED_BYTES = 48 * 1024 * 1024;
  const STRUCTURED_FORMAT = 'etm-structured-clone-v1';
  const local = [];
  const session = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const name = localStorage.key(index);
    if (name !== null) local.push({ name, value: localStorage.getItem(name) ?? '' });
  }
  for (let index = 0; index < sessionStorage.length; index += 1) {
    const name = sessionStorage.key(index);
    if (name !== null) session.push({ name, value: sessionStorage.getItem(name) ?? '' });
  }

  function bytesToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  }

  async function encodeStructured(value) {
    const nodes = [];
    const seen = new Map();
    async function encode(input) {
      if (input === null || typeof input === 'string' || typeof input === 'boolean') return input;
      if (typeof input === 'number') {
        if (Number.isNaN(input)) return { $type: 'Number', value: 'NaN' };
        if (input === Infinity) return { $type: 'Number', value: 'Infinity' };
        if (input === -Infinity) return { $type: 'Number', value: '-Infinity' };
        if (Object.is(input, -0)) return { $type: 'Number', value: '-0' };
        return input;
      }
      if (typeof input === 'undefined') return { $type: 'Undefined' };
      if (typeof input === 'bigint') return { $type: 'BigInt', value: input.toString() };
      if (typeof input !== 'object') throw new Error('Unsupported structured-clone value');
      if (seen.has(input)) return { $ref: seen.get(input) };

      const id = nodes.length;
      seen.set(input, id);
      nodes.push(null);
      let node;
      if (Array.isArray(input)) {
        const items = [];
        for (let index = 0; index < input.length; index += 1) {
          if (Object.hasOwn(input, index)) items.push([index, await encode(input[index])]);
        }
        node = { type: 'Array', length: input.length, items };
      } else if (input instanceof Date) {
        node = { type: 'Date', value: String(input.getTime()) };
      } else if (input instanceof RegExp) {
        node = { type: 'RegExp', source: input.source, flags: input.flags, lastIndex: input.lastIndex };
      } else if (input instanceof ArrayBuffer) {
        node = { type: 'ArrayBuffer', base64: bytesToBase64(input) };
      } else if (ArrayBuffer.isView(input)) {
        const slice = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
        node = {
          type: input instanceof DataView ? 'DataView' : 'TypedArray',
          name: input.constructor.name,
          base64: bytesToBase64(slice)
        };
      } else if (input instanceof Map) {
        const entries = [];
        for (const [key, item] of input) entries.push([await encode(key), await encode(item)]);
        node = { type: 'Map', entries };
      } else if (input instanceof Set) {
        const values = [];
        for (const item of input) values.push(await encode(item));
        node = { type: 'Set', values };
      } else if (typeof Blob !== 'undefined' && input instanceof Blob) {
        const isFile = typeof File !== 'undefined' && input instanceof File;
        node = {
          type: isFile ? 'File' : 'Blob',
          mimeType: input.type,
          base64: bytesToBase64(await input.arrayBuffer()),
          ...(isFile ? { name: input.name, lastModified: input.lastModified } : {})
        };
      } else if (input instanceof Error) {
        node = {
          type: 'Error',
          name: input.name,
          message: input.message,
          stack: input.stack || '',
          ...(Object.hasOwn(input, 'cause') ? { cause: await encode(input.cause) } : {})
        };
      } else {
        if (Object.prototype.toString.call(input) !== '[object Object]') {
          throw new Error('Unsupported structured-clone object');
        }
        const entries = [];
        for (const key of Object.keys(input)) entries.push([key, await encode(input[key])]);
        node = {
          type: 'Object',
          nullPrototype: Object.getPrototypeOf(input) === null,
          entries
        };
      }
      nodes[id] = node;
      return { $ref: id };
    }
    return { format: STRUCTURED_FORMAT, root: await encode(value), nodes };
  }

  const databases = [];
  let recordCount = 0;
  let serializedBytes = 0;
  let indexedDbComplete = typeof indexedDB.databases === 'function';

  async function encoded(value) {
    const output = await encodeStructured(value);
    const source = JSON.stringify(output);
    serializedBytes += new TextEncoder().encode(source).byteLength;
    if (serializedBytes > MAX_SERIALIZED_BYTES) throw new Error('indexedDB snapshot limit reached');
    return output;
  }

  async function readDatabase(info) {
    return new Promise((resolve) => {
      const request = indexedDB.open(info.name);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
      request.onsuccess = async () => {
        const database = request.result;
        const result = { name: database.name, version: database.version, stores: [] };
        try {
          for (const storeName of database.objectStoreNames) {
            const storeResult = await new Promise((resolveStore) => {
              const transaction = database.transaction(storeName, 'readonly');
              const store = transaction.objectStore(storeName);
              const rawRecords = [];
              const output = {
                name: store.name,
                keyPath: store.keyPath,
                autoIncrement: store.autoIncrement,
                indexes: [...store.indexNames].map((name) => {
                  const index = store.index(name);
                  return {
                    name: index.name,
                    keyPath: index.keyPath,
                    unique: index.unique,
                    multiEntry: index.multiEntry
                  };
                }),
                records: []
              };
              const cursorRequest = store.openCursor();
              cursorRequest.onerror = () => resolveStore(null);
              cursorRequest.onsuccess = () => {
                const cursor = cursorRequest.result;
                if (!cursor) return resolveStore({ output, rawRecords });
                recordCount += 1;
                if (recordCount > MAX_INDEXED_DB_RECORDS) return resolveStore(null);
                rawRecords.push({ key: cursor.key, value: cursor.value });
                cursor.continue();
              };
            });
            if (!storeResult) {
              indexedDbComplete = false;
              continue;
            }
            try {
              for (const record of storeResult.rawRecords) {
                storeResult.output.records.push({
                  key: await encoded(record.key),
                  value: await encoded(record.value)
                });
              }
              result.stores.push(storeResult.output);
            } catch {
              indexedDbComplete = false;
            }
          }
          resolve(result);
        } catch {
          resolve(null);
        } finally {
          database.close();
        }
      };
    });
  }

  if (indexedDbComplete) {
    try {
      for (const info of await indexedDB.databases()) {
        if (!info?.name) continue;
        const database = await readDatabase(info);
        if (database) databases.push(database);
        else indexedDbComplete = false;
      }
    } catch {
      indexedDbComplete = false;
    }
  }

  return {
    localStorage: local,
    sessionStorage: session,
    indexedDB: databases,
    coverage: [
      'cookies',
      'localStorage',
      'sessionStorage',
      indexedDbComplete ? 'indexedDB' : 'indexedDB_partial'
    ]
  };
}
