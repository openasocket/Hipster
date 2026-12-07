'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(ROOT, 'assets');
const BUILD_ASSETS_PATH = path.join(ROOT, 'scripts', 'build-assets.py');

function collectSvgFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSvgFiles(full));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.svg')) {
      results.push(full);
    }
  }
  return results.sort();
}

const VALID_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g;

function assertNoUnescapedXmlChars(str, contextLabel, allowLt = false) {
  if (!allowLt && str.includes('<')) {
    assert.fail(`${contextLabel} contains unescaped '<'`);
  }
  const stripped = str.replace(VALID_ENTITY_RE, '');
  if (stripped.includes('&')) {
    assert.fail(`${contextLabel} contains unescaped '&' outside valid XML entities`);
  }
}

function validateSvgXml(xml, fileLabel) {
  assert.strictEqual(typeof xml, 'string', `${fileLabel}: expected string`);
  assert.ok(xml.trim().length > 0, `${fileLabel}: empty SVG`);
  assert.ok(!/<script\b/i.test(xml), `${fileLabel}: forbidden <script> tag`);

  let i = 0;
  const n = xml.length;
  const stack = [];
  let rootCount = 0;
  let rootTag = null;

  // Skip optional UTF-8 BOM and leading whitespace
  if (xml.charCodeAt(0) === 0xFEFF) i = 1;
  while (i < n && /\s/.test(xml[i])) i++;

  // Optional XML declaration
  if (xml.startsWith('<?xml', i)) {
    const declEnd = xml.indexOf('?>', i + 5);
    assert.notStrictEqual(declEnd, -1, `${fileLabel}: unterminated XML declaration`);
    i = declEnd + 2;
  }

  while (i < n) {
    if (xml[i] === '<') {
      if (xml.startsWith('<!--', i)) {
        const end = xml.indexOf('-->', i + 4);
        assert.notStrictEqual(end, -1, `${fileLabel}: unterminated XML comment`);
        const body = xml.slice(i + 4, end);
        assert.ok(!body.includes('--'), `${fileLabel}: XML comment must not contain '--'`);
        assert.ok(!body.endsWith('-'), `${fileLabel}: XML comment must not end with '-'`);
        i = end + 3;
        continue;
      }

      if (xml.startsWith('<![CDATA[', i)) {
        const end = xml.indexOf(']]>', i + 9);
        assert.notStrictEqual(end, -1, `${fileLabel}: unterminated CDATA section`);
        assert.ok(stack.length > 0, `${fileLabel}: CDATA outside root element`);
        i = end + 3;
        continue;
      }

      if (xml.startsWith('</', i)) {
        const closeEnd = xml.indexOf('>', i + 2);
        assert.notStrictEqual(closeEnd, -1, `${fileLabel}: unterminated closing tag`);
        const tagName = xml.slice(i + 2, closeEnd).trim();
        assert.match(tagName, /^[A-Za-z_][\w:.-]*$/, `${fileLabel}: invalid closing tag name '${tagName}'`);
        assert.ok(stack.length > 0, `${fileLabel}: unexpected closing tag </${tagName}>`);
        const expected = stack.pop();
        assert.strictEqual(tagName, expected, `${fileLabel}: mismatched closing tag </${tagName}> (expected </${expected}>)`);
        i = closeEnd + 1;
        continue;
      }

      // Opening or self-closing tag
      let j = i + 1;
      const nameMatch = /^[A-Za-z_][\w:.-]*/.exec(xml.slice(j));
      assert.ok(nameMatch, `${fileLabel}: invalid opening tag near offset ${i}`);
      const tagName = nameMatch[0];
      j += tagName.length;

      if (stack.length === 0) {
        rootCount += 1;
        if (rootCount === 1) rootTag = tagName;
        assert.strictEqual(rootCount, 1, `${fileLabel}: multiple root elements`);
      }

      // Parse attributes
      let selfClosing = false;
      while (j < n) {
        while (j < n && /\s/.test(xml[j])) j++;
        assert.ok(j < n, `${fileLabel}: unterminated start tag <${tagName}>`);
        if (xml.startsWith('/>', j)) {
          selfClosing = true;
          j += 2;
          break;
        }
        if (xml[j] === '>') {
          j += 1;
          break;
        }

        const attrMatch = /^([A-Za-z_][\w:.-]*)\s*=\s*(["'])/.exec(xml.slice(j));
        assert.ok(attrMatch, `${fileLabel}: malformed attribute in <${tagName}> near offset ${j}`);
        const attrName = attrMatch[1];
        const quote = attrMatch[2];
        j += attrMatch[0].length;
        const valEnd = xml.indexOf(quote, j);
        assert.notStrictEqual(valEnd, -1, `${fileLabel}: unterminated attribute ${attrName} in <${tagName}>`);
        const attrVal = xml.slice(j, valEnd);
        assertNoUnescapedXmlChars(attrVal, `${fileLabel} attribute ${attrName} on <${tagName}>`, false);
        j = valEnd + 1;
      }

      if (!selfClosing) {
        stack.push(tagName);
      }
      i = j;
    } else {
      const nextTag = xml.indexOf('<', i);
      const text = nextTag === -1 ? xml.slice(i) : xml.slice(i, nextTag);
      if (stack.length === 0) {
        assert.strictEqual(text.trim(), '', `${fileLabel}: non-whitespace text outside root element`);
      } else {
        assertNoUnescapedXmlChars(text, `${fileLabel} text inside <${stack[stack.length - 1]}>`, false);
      }
      i = nextTag === -1 ? n : nextTag;
    }
  }

  assert.strictEqual(rootCount, 1, `${fileLabel}: expected exactly 1 root element`);
  assert.strictEqual(rootTag, 'svg', `${fileLabel}: root element must be <svg>, got <${rootTag}>`);
  assert.strictEqual(stack.length, 0, `${fileLabel}: unclosed tag(s): ${stack.join(', ')}`);
}

function hasPython3() {
  const res = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  return res.status === 0;
}

test('assets directory contains all expected SVG files (>= 17) and every SVG is valid XML', () => {
  const svgFiles = collectSvgFiles(ASSETS_DIR);
  assert.ok(
    svgFiles.length >= 17,
    `Expected at least 17 SVG files under assets/, found ${svgFiles.length}`,
  );

  for (const file of svgFiles) {
    const rel = path.relative(ROOT, file);
    const content = fs.readFileSync(file, 'utf8');
    validateSvgXml(content, rel);
  }

  if (hasPython3()) {
    const pyCheck = spawnSync(
      'python3',
      ['-c', 'import xml.etree.ElementTree as ET, sys; [ET.parse(p) for p in sys.argv[1:]]', ...svgFiles],
      { encoding: 'utf8' },
    );
    assert.strictEqual(
      pyCheck.status,
      0,
      `python3 ET.parse failed:\n${pyCheck.stderr || pyCheck.stdout}`,
    );
  }
});

test('scripts/build-assets.py compiles and implements XML escaping, comment validation, iconutil stderr warning, and cross-platform mono fonts', () => {
  const src = fs.readFileSync(BUILD_ASSETS_PATH, 'utf8');

  assert.match(src, /\bimport sys\b/);
  assert.match(src, /xml\.etree\.ElementTree as ET/);
  assert.match(src, /from xml\.sax\.saxutils import escape as xml_escape/);
  assert.match(src, /def escape_xml_text\(/);
  assert.match(src, /def escape_xml_attr\(/);
  assert.match(src, /def format_xml_comment\(/);
  assert.match(src, /"--" in .*endswith\("-"\)|endswith\("-"\).* "--" in /);
  assert.match(src, /ET\.fromstring\(/);
  assert.match(src, /file=sys\.stderr/);
  assert.match(src, /shutil\.which\("iconutil"\)/);
  assert.match(src, /CalledProcessError,\s*OSError/);
  assert.match(src, /DejaVuSansMono/);
  assert.match(src, /LiberationMono/);
  assert.match(src, /UbuntuMono/);
  assert.match(src, /C:\/Windows\/Fonts\/consola/);
  assert.match(src, /C:\/Windows\/Fonts\/cour/);
  assert.ok(!/except Exception:\s*\n\s*pass\b/.test(src), 'bare except Exception: pass should not remain');

  if (hasPython3()) {
    const compileRes = spawnSync('python3', ['-B', '-c', "import sys; compile(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1], 'exec')", BUILD_ASSETS_PATH], { encoding: 'utf8' });
    assert.strictEqual(
      compileRes.status,
      0,
      `py_compile failed:\n${compileRes.stderr || compileRes.stdout}`,
    );
  }
});

function readPngDimensions(pngBuf) {
  assert.ok(pngBuf.length > 24, 'PNG buffer too short');
  assert.strictEqual(
    pngBuf.subarray(0, 8).toString('hex'),
    '89504e470d0a1a0a',
    'Invalid PNG signature',
  );
  assert.strictEqual(pngBuf.subarray(12, 16).toString('ascii'), 'IHDR', 'Missing IHDR chunk');
  return {
    width: pngBuf.readUInt32BE(16),
    height: pngBuf.readUInt32BE(20),
  };
}

test('canonical 512x512 serrated tax-stamp verification seals enforce PNG/SVG parity and light-identity polarity', () => {
  const stems = [
    'seal',
    'seal-light',
    'seal-dark',
    'seal-samuel',
    'seal-samuel-light',
    'seal-samuel-dark',
    'seal-samantha',
    'seal-samantha-light',
    'seal-samantha-dark',
  ];

  const pngBytes = {};
  const svgText = {};
  for (const stem of stems) {
    const pngPath = path.join(ASSETS_DIR, `${stem}.png`);
    const svgPath = path.join(ASSETS_DIR, `${stem}.svg`);
    assert.strictEqual(fs.existsSync(pngPath), true, `Missing ${stem}.png`);
    assert.strictEqual(fs.existsSync(svgPath), true, `Missing ${stem}.svg`);

    const png = fs.readFileSync(pngPath);
    const dims = readPngDimensions(png);
    assert.deepStrictEqual(dims, { width: 512, height: 512 }, `${stem}.png must be 512x512`);

    const svg = fs.readFileSync(svgPath, 'utf8');
    assert.match(svg, /\bwidth="512"/, `${stem}.svg missing width="512"`);
    assert.match(svg, /\bheight="512"/, `${stem}.svg missing height="512"`);
    assert.match(svg, /\bviewBox="0 0 512 512"/, `${stem}.svg missing viewBox="0 0 512 512"`);
    const expectedUri = `data:image/png;base64,${png.toString('base64')}`;
    assert.ok(svg.includes(expectedUri), `${stem}.svg must wrap exact lossless ${stem}.png payload`);

    pngBytes[stem] = png;
    svgText[stem] = svg;
  }

  // Light-identity contract: default seal.* === seal-light.* === promoted samuel light
  assert.ok(pngBytes.seal.equals(pngBytes['seal-light']), 'seal.png must match seal-light.png');
  assert.ok(pngBytes.seal.equals(pngBytes['seal-samuel']), 'seal.png must match seal-samuel.png');
  assert.ok(pngBytes.seal.equals(pngBytes['seal-samuel-light']), 'seal.png must match seal-samuel-light.png');
  assert.strictEqual(svgText.seal, svgText['seal-light'], 'seal.svg must match seal-light.svg');
  assert.strictEqual(svgText.seal, svgText['seal-samuel'], 'seal.svg must match seal-samuel.svg');
  assert.strictEqual(svgText.seal, svgText['seal-samuel-light'], 'seal.svg must match seal-samuel-light.svg');

  // Dark contract & distinctness
  assert.ok(pngBytes['seal-dark'].equals(pngBytes['seal-samuel-dark']), 'seal-dark.png must match seal-samuel-dark.png');
  assert.ok(!pngBytes['seal-dark'].equals(pngBytes['seal-light']), 'seal-dark.png must differ from seal-light.png');

  // Dual-variant Samantha contract
  assert.ok(pngBytes['seal-samantha'].equals(pngBytes['seal-samantha-light']), 'seal-samantha.png must match seal-samantha-light.png');
  assert.ok(!pngBytes['seal-samantha'].equals(pngBytes['seal-samantha-dark']), 'seal-samantha.png must differ from seal-samantha-dark.png');
  assert.ok(!pngBytes['seal-samantha'].equals(pngBytes['seal-samuel']), 'seal-samantha.png must differ from seal-samuel.png');
});
