// IndexedDB: nur was db.js benutzt
export const stores = { songs: new Map(), audioBlobs: new Map(), profile: new Map(), sessions: new Map() };
let nextSessionId = 1;
const request = (result) => {
  const req = { result };
  setTimeout(() => req.onsuccess?.({ target: req }));
  return req;
};
const fakeDb = {
  transaction() {
    const tx = {
      objectStore: (name) => ({
        getAll: () => request([...stores[name].values()]),
        get: (id) => request(stores[name].get(id)),
        put: (rec) => request(stores[name].set(rec.id, rec)),
        delete: (id) => request(stores[name].delete(id)),
        add: (rec) => {
          const id = nextSessionId;
          nextSessionId += 1;
          stores[name].set(id, { ...rec, id });
          return request(id);
        }
      })
    };
    // Abschluss erst melden, wenn jemand darauf wartet
    Object.defineProperty(tx, 'oncomplete', { set: (fn) => setTimeout(fn) });
    return tx;
  }
};

globalThis.indexedDB = { open: () => request(fakeDb) };
