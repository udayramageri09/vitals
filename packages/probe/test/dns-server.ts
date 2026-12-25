import { createSocket } from 'node:dgram';
import { once } from 'node:events';

type Answer = string[] | 'servfail' | 'silent';

// A name that isn't listed doesn't exist. A listed name without a type
// exists, but has no address of that type. A CNAME makes the name an alias:
// the reply holds the CNAME, then the addresses of the name it points to.
export type Zone = Record<
  string,
  { A?: Answer; AAAA?: Answer } | { CNAME: string }
>;

const typeNames = new Map([
  [1, 'A'],
  [28, 'AAAA'],
] as const);

// A small DNS server on 127.0.0.1 that answers only from the given zone.
export async function startDnsServer(zone: Zone) {
  const queries: string[] = [];
  const socket = createSocket('udp4');

  socket.on('message', (query, client) => {
    const { name, type, question } = readQuestion(query);
    queries.push(`${type} ${name}`);

    const entry = zone[name];
    const alias = entry && 'CNAME' in entry ? entry.CNAME : undefined;
    const records = alias === undefined ? entry : zone[alias];
    if (records && 'CNAME' in records) {
      throw new Error('The fake DNS server follows only one CNAME');
    }
    const answer = records?.[type] ?? [];
    if (answer === 'silent') return;

    // Response codes: 0 is no error, 2 is SERVFAIL, 3 is NXDOMAIN.
    const code = !records ? 3 : answer === 'servfail' ? 2 : 0;
    const addresses = answer === 'servfail' ? [] : answer;

    const answers =
      alias === undefined
        ? addresses.map((ip) => addressRecord(sameName, ip))
        : [
            toRecord(sameName, 5, encodeName(alias)),
            ...addresses.map((ip) => addressRecord(encodeName(alias), ip)),
          ];

    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2); // The same id as the query.
    header.writeUInt16BE(0x8180 | code, 2); // A response, with recursion.
    header.writeUInt16BE(1, 4); // One question.
    header.writeUInt16BE(answers.length, 6);
    const reply = Buffer.concat([header, question, ...answers]);
    socket.send(reply, client.port, client.address);
  });

  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');

  return {
    address: `127.0.0.1:${socket.address().port}`,
    // Every query received, e.g. 'A example.test'.
    queries,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

// The question starts after the 12-byte header: the name as labels, each with
// its length in front, then a zero, the type and the class.
function readQuestion(query: Buffer) {
  const labels: string[] = [];
  let offset = 12;
  for (let length = query.readUInt8(offset); length > 0;) {
    labels.push(query.toString('latin1', offset + 1, offset + 1 + length));
    offset += 1 + length;
    length = query.readUInt8(offset);
  }
  const type = typeNames.get(query.readUInt16BE(offset + 1) as 1 | 28);
  if (!type) throw new Error('The fake DNS server only knows A and AAAA');
  return {
    name: labels.join('.').toLowerCase(),
    type,
    question: query.subarray(12, offset + 5),
  };
}

// Points back to the name in the question, at byte 12.
const sameName = Buffer.from([0xc0, 0x0c]);

function encodeName(name: string): Buffer {
  const labels = name
    .split('.')
    .map((label) => Buffer.from([label.length, ...Buffer.from(label)]));
  return Buffer.concat([...labels, Buffer.from([0])]);
}

function addressRecord(name: Buffer, ip: string): Buffer {
  return ip.includes(':')
    ? toRecord(name, 28, ipv6Bytes(ip))
    : toRecord(name, 1, Buffer.from(ip.split('.').map(Number)));
}

function toRecord(name: Buffer, type: number, data: Buffer): Buffer {
  const fields = Buffer.alloc(10);
  fields.writeUInt16BE(type, 0);
  fields.writeUInt16BE(1, 2); // Class: internet.
  fields.writeUInt32BE(60, 4); // Time to live, in seconds.
  fields.writeUInt16BE(data.length, 8);
  return Buffer.concat([name, fields, data]);
}

function ipv6Bytes(ip: string): Buffer {
  const [head = [], tail = []] = ip
    .split('::')
    .map((half) => half.split(':').filter(Boolean));
  const zeros = Array<string>(8 - head.length - tail.length).fill('0');
  const bytes = Buffer.alloc(16);
  [...head, ...zeros, ...tail].forEach((group, index) => {
    bytes.writeUInt16BE(parseInt(group, 16), index * 2);
  });
  return bytes;
}
