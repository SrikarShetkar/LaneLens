// Explicit local saves only. Never keep the original video.
function transaction(mode, operation) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('lanelens-prototype', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('records', {keyPath:'reference'});
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('records', mode);
      const request = operation(tx.objectStore('records'));
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}
export const listRecords = () => transaction('readonly', store => store.getAll());
export const saveRecord = record => transaction('readwrite', store => store.put(record));
export const removeRecord = key => transaction('readwrite', store => store.delete(key));
