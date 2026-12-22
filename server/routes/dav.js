// CardDAV (RFC 6352) + Exchange Autodiscover / ActiveSync 发现 + Thunderbird/Apple 自动配置
import express, { Router } from 'express';
import { q, now, getSetting } from '../db.js';
import { config } from '../config.js';
import { verifyProtocolAuth, serverHost } from '../util/protocol-auth.js';

const router = Router();
const textParser = express.text({
  type: ['application/xml', 'text/xml', 'text/vcard', 'text/x-vcard', 'text/plain'],
  limit: '2mb',
});

function xmlEsc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

function vcardEsc(s) {
  return String(s ?? '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/;/g, '\\;').replace(/,/g, '\\,');
}

function vcardUnesc(s) {
  return String(s ?? '').replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\').trim();
}

function parseBasicAuth(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return null;
  try {
    const raw = Buffer.from(h.slice(6).trim(), 'base64').toString('utf8');
    const i = raw.indexOf(':');
    if (i < 0) return null;
    return { username: raw.slice(0, i), password: raw.slice(i + 1) };
  } catch {
    return null;
  }
}

function requireBasic(protocol, realm) {
  return async (req, res, next) => {
    const creds = parseBasicAuth(req);
    if (!creds) {
      res.setHeader('WWW-Authenticate', `Basic realm="${realm}"`);
      return res.status(401).send('Authentication required');
    }
    const authRes = await verifyProtocolAuth(creds.username, creds.password, protocol);
    if (!authRes.ok) {
      res.setHeader('WWW-Authenticate', `Basic realm="${realm}"`);
      return res.status(401).send('Authentication failed: ' + authRes.reason);
    }
    req.davUser = authRes.user;
    next();
  };
}

function contactToVcard(c) {
  const rev = new Date(c.updated_at || c.created_at || Date.now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `UID:openmail-contact-${c.id}`,
    `FN:${vcardEsc(c.name || c.email)}`,
    `N:${vcardEsc(c.name || c.email)};;;;`,
    `EMAIL;TYPE=INTERNET:${vcardEsc(c.email)}`,
    c.organization ? `ORG:${vcardEsc(c.organization)}` : null,
    c.phone ? `TEL;TYPE=CELL:${vcardEsc(c.phone)}` : null,
    c.note ? `NOTE:${vcardEsc(c.note)}` : null,
    `REV:${rev}`,
    'END:VCARD',
  ].filter(Boolean).join('\r\n') + '\r\n';
}

function parseVcard(body) {
  const unfolded = String(body || '').replace(/\r?\n[ \t]/g, '');
  const field = (re) => {
    const m = unfolded.match(re);
    return m ? vcardUnesc(m[1]) : '';
  };
  const email = field(/^EMAIL[^:]*:(.+)$/mi).toLowerCase();
  const fn = field(/^FN[^:]*:(.+)$/mi);
  const org = field(/^ORG[^:]*:(.+)$/mi);
  const tel = field(/^TEL[^:]*:(.+)$/mi);
  const note = field(/^NOTE[^:]*:(.+)$/mi);
  return { name: fn || email, email, organization: org, phone: tel, note };
}

function contactEtag(c) {
  return `"om-c-${c.id}-${c.updated_at || c.created_at || 0}"`;
}

function contactIdFromParam(uidParam) {
  const raw = String(uidParam || '').replace(/\.vcf$/i, '');
  const m = raw.match(/^(?:openmail-contact-)?(\d+)$/);
  return m ? Number(m[1]) : null;
}

// ---------- 自动发现：Mozilla / Apple Autoconfig ----------
router.get('/.well-known/autoconfig/mail/config-v1.1.xml', (req, res) => {
  const host = xmlEsc(serverHost());
  const site = xmlEsc(getSetting('site_name', config.siteName));
  const domain = xmlEsc(config.primaryDomain);
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="${domain}">
    <domain>${domain}</domain>
    <displayName>${site}</displayName>
    <displayShortName>${site}</displayShortName>
    <incomingServer type="imap">
      <hostname>${host}</hostname>
      <port>${config.imapsPort}</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </incomingServer>
    <incomingServer type="imap">
      <hostname>${host}</hostname>
      <port>${config.imapPort}</port>
      <socketType>STARTTLS</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </incomingServer>
    <incomingServer type="pop3">
      <hostname>${host}</hostname>
      <port>${config.pop3sPort}</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>${host}</hostname>
      <port>${config.smtpsPort}</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </outgoingServer>
    <outgoingServer type="smtp">
      <hostname>${host}</hostname>
      <port>${config.submissionPort}</port>
      <socketType>STARTTLS</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </outgoingServer>
  </emailProvider>
</clientConfig>`);
});

// ---------- Exchange Autodiscover & ActiveSync ----------
const autodiscoverHandler = [
  requireBasic('exchange', 'OpenMail Exchange'),
  textParser,
  (req, res) => {
    const host = xmlEsc(serverHost());
    const user = req.davUser;
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.send(`<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
  <Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a">
    <User>
      <DisplayName>${xmlEsc(user.display_name || user.address)}</DisplayName>
      <EMailAddress>${xmlEsc(user.address)}</EMailAddress>
    </User>
    <Account>
      <AccountType>email</AccountType>
      <Action>settings</Action>
      <Protocol>
        <Type>IMAP</Type>
        <Server>${host}</Server>
        <Port>${config.imapsPort}</Port>
        <LoginName>${xmlEsc(user.address)}</LoginName>
        <DomainRequired>off</DomainRequired>
        <SPA>off</SPA>
        <SSL>on</SSL>
        <AuthRequired>on</AuthRequired>
      </Protocol>
      <Protocol>
        <Type>POP3</Type>
        <Server>${host}</Server>
        <Port>${config.pop3sPort}</Port>
        <LoginName>${xmlEsc(user.address)}</LoginName>
        <DomainRequired>off</DomainRequired>
        <SPA>off</SPA>
        <SSL>on</SSL>
        <AuthRequired>on</AuthRequired>
      </Protocol>
      <Protocol>
        <Type>SMTP</Type>
        <Server>${host}</Server>
        <Port>${config.smtpsPort}</Port>
        <LoginName>${xmlEsc(user.address)}</LoginName>
        <DomainRequired>off</DomainRequired>
        <SPA>off</SPA>
        <SSL>on</SSL>
        <AuthRequired>on</AuthRequired>
      </Protocol>
    </Account>
  </Response>
</Autodiscover>`);
  },
];

router.all(['/autodiscover/autodiscover.xml', '/Autodiscover/Autodiscover.xml'], ...autodiscoverHandler);

router.all('/Microsoft-Server-ActiveSync', requireBasic('exchange', 'OpenMail Exchange ActiveSync'), (req, res) => {
  res.setHeader('MS-Server-ActiveSync', '15.0');
  res.setHeader('MS-ASProtocolVersions', '14.1,16.0,16.1');
  res.setHeader('MS-ASProtocolCommands', 'Sync,FolderSync,Ping,Provision,SendMail');
  res.setHeader('Allow', 'OPTIONS, POST');
  if (req.method === 'OPTIONS') return res.status(200).end();
  res.status(501).json({
    ok: false,
    message: 'OpenMail Exchange Autodiscover 已就绪；完整邮件与通讯录同步请通过 Autodiscover 或 IMAP/SMTP + CardDAV 连接。',
    autodiscover: `${config.baseUrl.replace(/\/+$/, '')}/autodiscover/autodiscover.xml`,
    carddav: `${config.baseUrl.replace(/\/+$/, '')}/carddav/`,
  });
});

// ---------- CardDAV (RFC 6352) ----------
router.all('/.well-known/carddav', (req, res) => {
  res.redirect(301, '/carddav/');
});

router.use('/carddav', (req, res, next) => {
  res.setHeader('DAV', '1, 2, addressbook');
  res.setHeader('Allow', 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, REPORT');
  if (req.method === 'OPTIONS') return res.status(200).end();
  next();
});

router.use('/carddav', requireBasic('carddav', 'OpenMail CardDAV'), textParser);

function ensureOwnAddress(req, res, next) {
  const email = decodeURIComponent(req.params.email || '').toLowerCase();
  if (email !== req.davUser.address.toLowerCase()) {
    return res.status(403).send('Forbidden');
  }
  next();
}

function sendMultiStatus(res, responses) {
  res.status(207);
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.send(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav">
${responses.join('\n')}
</d:multistatus>`);
}

// 1) 根路径发现 current-user-principal
router.all(['/carddav', '/carddav/'], (req, res) => {
  const enc = encodeURIComponent(req.davUser.address);
  if (req.method === 'PROPFIND' || req.method === 'GET') {
    return sendMultiStatus(res, [`  <d:response>
    <d:href>/carddav/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/></d:resourcetype>
        <d:current-user-principal><d:href>/carddav/principals/${enc}/</d:href></d:current-user-principal>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`]);
  }
  res.status(405).end();
});

// 2) Principal 发现 addressbook-home-set
router.all(['/carddav/principals/:email', '/carddav/principals/:email/'], ensureOwnAddress, (req, res) => {
  const enc = encodeURIComponent(req.davUser.address);
  if (req.method === 'PROPFIND' || req.method === 'GET') {
    return sendMultiStatus(res, [`  <d:response>
    <d:href>/carddav/principals/${enc}/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:principal/></d:resourcetype>
        <d:displayname>${xmlEsc(req.davUser.display_name || req.davUser.address)}</d:displayname>
        <card:addressbook-home-set><d:href>/carddav/users/${enc}/</d:href></card:addressbook-home-set>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`]);
  }
  res.status(405).end();
});

// 3) Addressbook Home Set
router.all(['/carddav/users/:email', '/carddav/users/:email/'], ensureOwnAddress, (req, res) => {
  const enc = encodeURIComponent(req.davUser.address);
  const depth = String(req.headers.depth || '1');
  if (req.method === 'PROPFIND' || req.method === 'GET') {
    const responses = [`  <d:response>
    <d:href>/carddav/users/${enc}/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/></d:resourcetype>
        <d:displayname>${xmlEsc(req.davUser.display_name || req.davUser.address)}</d:displayname>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`];
    if (depth !== '0') {
      responses.push(`  <d:response>
    <d:href>/carddav/users/${enc}/contacts/</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><card:addressbook/></d:resourcetype>
        <d:displayname>OpenMail Contacts</d:displayname>
        <card:supported-address-data><card:address-data-type content-type="text/vcard" version="3.0"/></card:supported-address-data>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`);
    }
    return sendMultiStatus(res, responses);
  }
  res.status(405).end();
});

// 4) Addressbook 集合（PROPFIND / REPORT）
router.all(['/carddav/users/:email/contacts', '/carddav/users/:email/contacts/'], ensureOwnAddress, (req, res) => {
  const enc = encodeURIComponent(req.davUser.address);
  const baseHref = `/carddav/users/${enc}/contacts/`;
  const rows = q.all('SELECT * FROM contacts WHERE user_id = ? ORDER BY id', req.davUser.id);
  const ctag = `"om-ab-${rows.reduce((m, r) => Math.max(m, r.updated_at || r.created_at || 0), 0)}-${rows.length}"`;

  if (req.method === 'PROPFIND') {
    const depth = String(req.headers.depth || '1');
    const responses = [`  <d:response>
    <d:href>${baseHref}</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype><d:collection/><card:addressbook/></d:resourcetype>
        <d:displayname>OpenMail Contacts</d:displayname>
        <d:getetag>${ctag}</d:getetag>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`];
    if (depth !== '0') {
      for (const c of rows) {
        responses.push(`  <d:response>
    <d:href>${baseHref}${c.id}.vcf</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>${contactEtag(c)}</d:getetag>
        <d:getcontenttype>text/vcard; charset=utf-8</d:getcontenttype>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`);
      }
    }
    return sendMultiStatus(res, responses);
  }

  if (req.method === 'REPORT') {
    const body = String(req.body || '');
    const hrefs = [...body.matchAll(/<(?:[a-z0-9_-]+:)?href>([^<]+)<\/(?:[a-z0-9_-]+:)?href>/gi)].map(m => m[1]);
    let targetRows = rows;
    if (hrefs.length) {
      const ids = new Set(hrefs.map(h => contactIdFromParam(h.split('/').pop())).filter(Boolean));
      targetRows = rows.filter(r => ids.has(r.id));
    }
    const responses = targetRows.map(c => `  <d:response>
    <d:href>${baseHref}${c.id}.vcf</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>${contactEtag(c)}</d:getetag>
        <card:address-data>${xmlEsc(contactToVcard(c))}</card:address-data>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`);
    return sendMultiStatus(res, responses);
  }

  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'text/vcard; charset=utf-8');
    return res.send(rows.map(contactToVcard).join(''));
  }
  res.status(405).end();
});

// 5) 单个联系人 vCard（GET / PUT / DELETE）
router.all('/carddav/users/:email/contacts/:uid', ensureOwnAddress, (req, res) => {
  const id = contactIdFromParam(req.params.uid);

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (!id) return res.status(404).end();
    const c = q.get('SELECT * FROM contacts WHERE id = ? AND user_id = ?', id, req.davUser.id);
    if (!c) return res.status(404).end();
    res.setHeader('Content-Type', 'text/vcard; charset=utf-8');
    res.setHeader('ETag', contactEtag(c));
    return req.method === 'HEAD' ? res.status(200).end() : res.send(contactToVcard(c));
  }

  if (req.method === 'PUT') {
    const parsed = parseVcard(req.body);
    if (!parsed.email || !parsed.email.includes('@')) {
      return res.status(400).send('vCard missing valid EMAIL');
    }
    const existing = id
      ? q.get('SELECT * FROM contacts WHERE id = ? AND user_id = ?', id, req.davUser.id)
      : q.get('SELECT * FROM contacts WHERE user_id = ? AND email = ?', req.davUser.id, parsed.email);
    const ts = now();
    if (existing) {
      q.run(
        'UPDATE contacts SET name = ?, email = ?, organization = ?, phone = ?, note = ?, updated_at = ? WHERE id = ?',
        parsed.name || existing.name, parsed.email, parsed.organization, parsed.phone, parsed.note, ts, existing.id
      );
      const updated = q.get('SELECT * FROM contacts WHERE id = ?', existing.id);
      res.setHeader('ETag', contactEtag(updated));
      return res.status(204).end();
    }
    const info = q.run(
      'INSERT INTO contacts(user_id, name, email, organization, phone, note, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)',
      req.davUser.id, parsed.name, parsed.email, parsed.organization, parsed.phone, parsed.note, ts, ts
    );
    const created = q.get('SELECT * FROM contacts WHERE id = ?', info.lastInsertRowid);
    res.setHeader('ETag', contactEtag(created));
    return res.status(201).end();
  }

  if (req.method === 'DELETE') {
    if (!id) return res.status(404).end();
    const info = q.run('DELETE FROM contacts WHERE id = ? AND user_id = ?', id, req.davUser.id);
    return res.status(info.changes ? 204 : 404).end();
  }

  res.status(405).end();
});

export default router;
