'use strict';

const { promisify } = require('util');
const zlib = require('zlib');

const inflateRaw = promisify(zlib.inflateRaw);
const END_RECORD = 0x06054b50;
const CENTRAL_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
const MAX_ENTRIES = 5000;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;

function findEndRecord(buffer) {
  const lowest = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= lowest; offset -= 1) {
    if (buffer.readUInt32LE(offset) === END_RECORD) return offset;
  }
  throw new Error('This is not a readable ZIP file.');
}

// Reads the file list only. Pass an entry to readZipEntry for its content.
function listZipEntries(buffer) {
  const end = findEndRecord(buffer);
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff) throw new Error('ZIP64 archives are not supported.');
  if (count > MAX_ENTRIES) throw new Error(`The ZIP has more than ${MAX_ENTRIES} entries.`);

  const entries = [];
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_ENTRY) throw new Error('The ZIP file list is damaged.');
    const nameLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    entries.push({
      name: name.replace(/\\/g, '/'),
      encrypted: (buffer.readUInt16LE(offset + 8) & 1) === 1,
      method: buffer.readUInt16LE(offset + 10),
      compressedSize: buffer.readUInt32LE(offset + 20),
      size: buffer.readUInt32LE(offset + 24),
      headerOffset: buffer.readUInt32LE(offset + 42),
    });
    offset += 46 + nameLength + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
  }
  return entries.filter((entry) => !entry.name.endsWith('/'));
}

async function readZipEntry(buffer, entry) {
  if (entry.encrypted) throw new Error(`'${entry.name}' is encrypted.`);
  if (entry.size > MAX_ENTRY_BYTES) throw new Error(`'${entry.name}' is too large to read.`);
  const header = entry.headerOffset;
  if (header + 30 > buffer.length || buffer.readUInt32LE(header) !== LOCAL_ENTRY) throw new Error(`'${entry.name}' is damaged in the ZIP.`);
  const start = header + 30 + buffer.readUInt16LE(header + 26) + buffer.readUInt16LE(header + 28);
  const data = buffer.slice(start, start + entry.compressedSize);
  if (entry.method === 0) return data;
  if (entry.method === 8) return await inflateRaw(data, { maxOutputLength: MAX_ENTRY_BYTES });
  throw new Error(`'${entry.name}' uses an unsupported ZIP compression method.`);
}

module.exports = { listZipEntries, readZipEntry };
