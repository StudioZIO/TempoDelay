import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('@vercel/node/node_modules/typescript');

// One property measures the whole StudioZIO network, so a hub -> product ->
// download journey is one session. This site reported to G-9LS1G2PR3R until the
// consolidation; that property keeps its history as a read-only archive.
const measurementId = 'G-VL8Z542XMP';
// The six hosts the one property measures. The same list is entered in the
// GA4 console under the data stream's configured domains, which is what drives
// referral exclusion; this copy is what makes the session survive the hop.
// The conversions this site reports. Kept identical to the EventName union in
// src/analytics.ts, which is what stops a new name being added by accident.
const approvedEvents = ['download_click', 'ab_toggle', 'early_access_submit'];
const networkDomains = [
  'www.studiozio.tech',
  'studiozio.vercel.app',
  'studioziomasteringsuite.vercel.app',
  'www.tempodelay.tech',
  'studioziomixrack.vercel.app',
  'zio-audio.vercel.app',
];
const jsBudgetBytes = 100 * 1024;
const cssBudgetBytes = 25 * 1024;
const fingerprintedAssetPattern = /^assets\/index-([A-Za-z0-9_-]{8,})\.(js|css)$/;
// Self-hosted design-system typefaces plus the OFL licences they ship under.
// Fonts are static, non-executable payload: never referenced from HTML, only
// from the first-party stylesheet's @font-face rules.
const fontAssetPattern = /^assets\/fonts\/(?:[a-z0-9-]+\.woff2|OFL-[a-z0-9-]+\.txt)$/;
// Crawler metadata. Served as a real file so /robots.txt is not swallowed by
// the SPA rewrite and returned as HTML, which is what made every audit report
// an invalid robots.txt. Static, non-executable, and referenced by crawlers
// rather than from the document, so it is exempt from the HTML-reference rule.
const staticRootPattern = /^(?:robots\.txt|sitemap\.xml|404\.html)$/;
// Loudness-matched A/B renders. Static media: never referenced from a
// script, only from <audio src>, and excluded from the executable-content
// scan because decoding AAC as UTF-8 produces meaningless matches.
const audioAssetPattern = /^audio\/[a-z0-9-]+\.(?:m4a|opus)$/;
const imageAssetPattern = /^images\/[a-z0-9-]+\.(?:png|webp)$/;
const woff2Signature = Buffer.from('wOF2', 'ascii');
// A WebP file is a RIFF container whose form type is WEBP: 'RIFF' at byte 0,
// the payload length, then 'WEBP' at byte 8.
const riffSignature = Buffer.from('RIFF', 'ascii');
const webpFormType = Buffer.from('WEBP', 'ascii');
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const fail = (contract, detail) => {
  throw new Error(`[${contract}] ${detail}`);
};

const countMatches = (text, expression) => [...text.matchAll(expression)].length;

const hasMeaningfulFingerprint = (fingerprint) => (
  fingerprint.length >= 8
  && (fingerprint.match(/[A-Za-z0-9]/g) ?? []).length >= 6
  && new Set(fingerprint).size >= 6
);

const verifyFingerprint = (assetPath, expectedExtension) => {
  const match = assetPath.match(fingerprintedAssetPattern);
  if (!match || match[2] !== expectedExtension || !hasMeaningfulFingerprint(match[1])) {
    fail(
      'FINGERPRINT_CONTRACT',
      `${assetPath} must contain a meaningful content fingerprint and end in .${expectedExtension}`,
    );
  }
};

const parseAttributes = (source) => {
  const attributes = new Map();
  const attributePattern = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

  for (const match of source.matchAll(attributePattern)) {
    const name = match[1].toLowerCase();
    if (attributes.has(name)) fail('HTML_ASSET_RESOLUTION', `duplicate HTML attribute: ${name}`);
    attributes.set(name, match[2] ?? match[3] ?? match[4] ?? '');
  }

  return attributes;
};

const toPosixPath = (value) => value.split(path.sep).join('/');

const listOutput = async (rootDirectory) => {
  const files = [];
  const directories = [];

  const visit = async (directory) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      fail('STRUCTURAL_OUTPUT', `cannot read output directory ${directory}: ${error.message}`);
    }

    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name);
      const relativePath = toPosixPath(path.relative(rootDirectory, absolutePath));

      if (entry.isSymbolicLink()) fail('OUTPUT_ALLOWLIST', `symbolic links are not permitted: ${relativePath}`);
      if (entry.isDirectory()) {
        directories.push(relativePath);
        await visit(absolutePath);
      } else if (entry.isFile()) {
        files.push(relativePath);
      } else {
        fail('OUTPUT_ALLOWLIST', `unsupported filesystem entry: ${relativePath}`);
      }
    }
  };

  await visit(rootDirectory);
  return { files: files.sort(), directories: directories.sort() };
};

const isExternalReference = (reference) => /^(?:https?:)?\/\//i.test(reference);

const normalizeLocalReference = async (reference, rootDirectory, context) => {
  if (!reference) fail('HTML_ASSET_RESOLUTION', `${context} has an empty asset reference`);
  if (/[?#]/.test(reference)) {
    fail('HTML_ASSET_RESOLUTION', `${context} must not use a query string or fragment: ${reference}`);
  }
  if (reference.includes('\\') || reference.includes('\0')) {
    fail('HTML_ASSET_RESOLUTION', `${context} contains an unsafe path separator or NUL: ${reference}`);
  }

  let decoded;
  try {
    decoded = decodeURIComponent(reference);
  } catch {
    fail('HTML_ASSET_RESOLUTION', `${context} contains invalid percent encoding: ${reference}`);
  }

  if (decoded.split('/').includes('..')) {
    fail('HTML_ASSET_RESOLUTION', `${context} attempts to escape the output root: ${reference}`);
  }

  const normalized = path.posix.normalize(decoded.replace(/^\/+/, '').replace(/^\.\//, ''));
  if (!normalized || normalized === '.' || normalized.startsWith('../')) {
    fail('HTML_ASSET_RESOLUTION', `${context} does not resolve to an output asset: ${reference}`);
  }

  const absolutePath = path.resolve(rootDirectory, ...normalized.split('/'));
  const relativePath = path.relative(rootDirectory, absolutePath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    fail('HTML_ASSET_RESOLUTION', `${context} resolves outside the output root: ${reference}`);
  }

  let metadata;
  try {
    metadata = await lstat(absolutePath);
  } catch {
    fail('HTML_ASSET_RESOLUTION', `${context} references a missing asset: ${normalized}`);
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    fail('HTML_ASSET_RESOLUTION', `${context} must resolve to a regular file: ${normalized}`);
  }

  return { normalized, absolutePath };
};

const verifyOfficialGoogleTagUrl = (source) => {
  let url;
  try {
    url = new URL(source);
  } catch {
    fail('GA4_EXACTNESS', `invalid external script URL: ${source}`);
  }

  const parameters = [...url.searchParams.entries()];
  if (
    url.protocol !== 'https:'
    || url.hostname !== 'www.googletagmanager.com'
    || url.port !== ''
    || url.username !== ''
    || url.password !== ''
    || url.pathname !== '/gtag/js'
    || url.hash !== ''
    || parameters.length !== 1
    || parameters[0][0] !== 'id'
    || parameters[0][1] !== measurementId
  ) {
    fail('GA4_EXACTNESS', `unapproved Google tag URL or parameters: ${source}`);
  }
};

const unwrapExpression = (expression) => {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isNonNullExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
};

const collectLexicalBindings = (sourceFile) => {
  const scopes = new WeakMap();
  const rootScope = { parent: null, bindings: new Map(), functionScope: true };

  const declare = (scope, name) => {
    if (!scope.bindings.has(name)) scope.bindings.set(name, { name, sources: [] });
    return scope.bindings.get(name);
  };

  const lookup = (scope, name) => {
    for (let current = scope; current; current = current.parent) {
      if (current.bindings.has(name)) return current.bindings.get(name);
    }
    return null;
  };

  const staticBindingPropertyName = (element) => {
    const property = element.propertyName ?? element.name;
    if (ts.isIdentifier(property) || ts.isStringLiteralLike(property)) return property.text;
    if (ts.isComputedPropertyName(property)) {
      const resolveComputedText = (expression) => {
        const node = unwrapExpression(expression);
        if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
          const left = resolveComputedText(node.left);
          const right = resolveComputedText(node.right);
          return left === null || right === null ? null : left + right;
        }
        return null;
      };
      return resolveComputedText(property.expression);
    }
    return null;
  };

  const registerPattern = (pattern, initializer, scope) => {
    if (ts.isIdentifier(pattern)) {
      const binding = declare(scope, pattern.text);
      if (initializer) binding.sources.push({ kind: 'expression', expression: initializer });
      return;
    }
    if (ts.isObjectBindingPattern(pattern)) {
      for (const element of pattern.elements) {
        if (element.dotDotDotToken || !ts.isIdentifier(element.name)) {
          registerPattern(element.name, null, scope);
          continue;
        }
        const property = staticBindingPropertyName(element);
        const binding = declare(scope, element.name.text);
        if (initializer && property) {
          binding.sources.push({ kind: 'property', base: initializer, property });
        }
      }
      return;
    }
    if (ts.isArrayBindingPattern(pattern)) {
      for (const element of pattern.elements) {
        if (ts.isBindingElement(element)) registerPattern(element.name, null, scope);
      }
    }
  };

  const declarationScope = (node, scope) => {
    const list = node.parent;
    if (!ts.isVariableDeclarationList(list) || (list.flags & ts.NodeFlags.BlockScoped)) return scope;
    let current = scope;
    while (current.parent && !current.functionScope) current = current.parent;
    return current;
  };

  const visit = (node, scope, reuseScope = false) => {
    scopes.set(node, scope);

    if (ts.isFunctionDeclaration(node) && node.name) declare(scope, node.name.text);
    if (ts.isClassDeclaration(node) && node.name) declare(scope, node.name.text);

    if (ts.isFunctionLike(node)) {
      const functionScope = { parent: scope, bindings: new Map(), functionScope: true };
      if (ts.isFunctionExpression(node) && node.name) declare(functionScope, node.name.text);
      for (const parameter of node.parameters) {
        registerPattern(parameter.name, parameter.initializer ?? null, functionScope);
        if (parameter.initializer) visit(parameter.initializer, functionScope);
      }
      if (node.body) visit(node.body, functionScope, true);
      return;
    }

    if (ts.isBlock(node) && !reuseScope) {
      const blockScope = { parent: scope, bindings: new Map(), functionScope: false };
      for (const statement of node.statements) visit(statement, blockScope);
      return;
    }

    if (ts.isVariableDeclaration(node)) {
      registerPattern(node.name, node.initializer ?? null, declarationScope(node, scope));
      if (node.initializer) visit(node.initializer, scope);
      return;
    }

    ts.forEachChild(node, (child) => visit(child, scope));
  };

  visit(sourceFile, rootScope, true);

  const assignmentOperators = new Set([
    ts.SyntaxKind.EqualsToken,
    ts.SyntaxKind.AmpersandAmpersandEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken,
    ts.SyntaxKind.QuestionQuestionEqualsToken,
  ]);
  const collectAssignments = (node) => {
    if (ts.isBinaryExpression(node) && assignmentOperators.has(node.operatorToken.kind)) {
      const left = unwrapExpression(node.left);
      if (ts.isIdentifier(left)) {
        const binding = lookup(scopes.get(node), left.text);
        if (binding) binding.sources.push({ kind: 'expression', expression: node.right });
      } else if (ts.isObjectLiteralExpression(left)) {
        for (const property of left.properties) {
          if (ts.isShorthandPropertyAssignment(property)) {
            const binding = lookup(scopes.get(node), property.name.text);
            if (binding) binding.sources.push({ kind: 'property', base: node.right, property: property.name.text });
          } else if (ts.isPropertyAssignment(property)) {
            const propertyName = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
              ? property.name.text
              : null;
            const target = unwrapExpression(property.initializer);
            if (propertyName && ts.isIdentifier(target)) {
              const binding = lookup(scopes.get(node), target.text);
              if (binding) binding.sources.push({ kind: 'property', base: node.right, property: propertyName });
            }
          }
        }
      }
    }
    ts.forEachChild(node, collectAssignments);
  };
  collectAssignments(sourceFile);

  return { scopes, lookup };
};

const verifyJavaScriptSemantics = (file, source, outputFiles) => {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const parseDiagnostics = sourceFile.parseDiagnostics ?? [];
  if (parseDiagnostics.length > 0) {
    const detail = ts.flattenDiagnosticMessageText(parseDiagnostics[0].messageText, ' ');
    fail('JAVASCRIPT_AST', `${file} cannot be parsed safely: ${detail}`);
  }

  const bindings = collectLexicalBindings(sourceFile);
  const scopeOf = (node) => bindings.scopes.get(node) ?? bindings.scopes.get(sourceFile);
  const bindingFor = (identifier) => bindings.lookup(scopeOf(identifier), identifier.text);
  const staticStringCache = new WeakMap();
  const windowBindingCache = new WeakMap();
  const documentBindingCache = new WeakMap();
  const createElementBindingCache = new WeakMap();
  const scriptNodeBindingCache = new WeakMap();
  const prohibitedLiteralBindingCache = new WeakMap();
  const globalCallableCaches = new Map();

  const resolveStaticString = (expression, seen = new Set()) => {
    const node = unwrapExpression(expression);
    if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = resolveStaticString(node.left, new Set(seen));
      const right = resolveStaticString(node.right, new Set(seen));
      return left === null || right === null ? null : left + right;
    }
    if (ts.isConditionalExpression(node)) {
      const whenTrue = resolveStaticString(node.whenTrue, new Set(seen));
      const whenFalse = resolveStaticString(node.whenFalse, new Set(seen));
      return whenTrue !== null && whenTrue === whenFalse ? whenTrue : null;
    }
    if (ts.isIdentifier(node)) {
      const binding = bindingFor(node);
      if (!binding || seen.has(binding) || binding.sources.length === 0) return null;
      if (staticStringCache.has(binding)) return staticStringCache.get(binding);
      const nextSeen = new Set(seen).add(binding);
      const values = binding.sources.map((candidate) => (
        candidate.kind === 'expression'
          ? resolveStaticString(candidate.expression, new Set(nextSeen))
          : null
      ));
      const resolved = values.length > 0 && values.every((value) => value !== null && value === values[0])
        ? values[0]
        : null;
      staticStringCache.set(binding, resolved);
      return resolved;
    }
    return null;
  };

  const getMember = (expression) => {
    const node = unwrapExpression(expression);
    if (ts.isPropertyAccessExpression(node)) return { object: node.expression, property: node.name.text };
    if (ts.isElementAccessExpression(node) && node.argumentExpression) {
      const property = resolveStaticString(node.argumentExpression);
      return property === null ? null : { object: node.expression, property };
    }
    return null;
  };

  const sourceCanResolve = (binding, predicate, seen) => {
    if (!binding || seen.has(binding)) return false;
    const nextSeen = new Set(seen).add(binding);
    return binding.sources.some((candidate) => predicate(candidate, nextSeen));
  };

  const isUnboundGlobal = (node, name) => (
    ts.isIdentifier(node) && node.text === name && bindingFor(node) === null
  );

  const isWindowExpression = (expression, seen = new Set()) => {
    const node = unwrapExpression(expression);
    if (['window', 'globalThis', 'self'].some((name) => isUnboundGlobal(node, name))) return true;
    if (!ts.isIdentifier(node)) return false;
    const binding = bindingFor(node);
    if (!binding) return false;
    if (windowBindingCache.has(binding)) return windowBindingCache.get(binding);
    const resolved = sourceCanResolve(binding, (candidate, nextSeen) => (
      candidate.kind === 'expression' && isWindowExpression(candidate.expression, nextSeen)
    ), seen);
    windowBindingCache.set(binding, resolved);
    return resolved;
  };

  const isDocumentExpression = (expression, seen = new Set()) => {
    const node = unwrapExpression(expression);
    if (isUnboundGlobal(node, 'document')) return true;
    const member = getMember(node);
    if (member?.property === 'document' && isWindowExpression(member.object, seen)) return true;
    if (!ts.isIdentifier(node)) return false;
    const binding = bindingFor(node);
    if (!binding) return false;
    if (documentBindingCache.has(binding)) return documentBindingCache.get(binding);
    const resolved = sourceCanResolve(binding, (candidate, nextSeen) => {
      if (candidate.kind === 'expression') return isDocumentExpression(candidate.expression, nextSeen);
      return candidate.property === 'document' && isWindowExpression(candidate.base, nextSeen);
    }, seen);
    documentBindingCache.set(binding, resolved);
    return resolved;
  };

  const isCreateElementReference = (expression, seen = new Set()) => {
    const node = unwrapExpression(expression);
    const member = getMember(node);
    if (member?.property === 'createElement' && isDocumentExpression(member.object, seen)) return true;
    if (ts.isCallExpression(node)) {
      const bindMember = getMember(node.expression);
      if (bindMember?.property === 'bind' && isCreateElementReference(bindMember.object, seen)) return true;
    }
    if (!ts.isIdentifier(node)) return false;
    const binding = bindingFor(node);
    if (!binding) return false;
    if (createElementBindingCache.has(binding)) return createElementBindingCache.get(binding);
    const resolved = sourceCanResolve(binding, (candidate, nextSeen) => {
      if (candidate.kind === 'expression') return isCreateElementReference(candidate.expression, nextSeen);
      return candidate.property === 'createElement' && isDocumentExpression(candidate.base, nextSeen);
    }, seen);
    createElementBindingCache.set(binding, resolved);
    return resolved;
  };

  const createElementArgument = (call) => {
    if (isCreateElementReference(call.expression)) return call.arguments[0] ?? null;
    const invocation = getMember(call.expression);
    if (invocation && ['call', 'apply'].includes(invocation.property)) {
      if (isCreateElementReference(invocation.object)) {
        if (invocation.property === 'call') return call.arguments[1] ?? null;
        const appliedArguments = call.arguments[1] ? unwrapExpression(call.arguments[1]) : null;
        if (!appliedArguments || !ts.isArrayLiteralExpression(appliedArguments)) return null;
        return appliedArguments.elements[0] ?? null;
      }
    }
    if (isGlobalObjectMethod(call.expression, 'Reflect', 'apply')) {
      if (!call.arguments[0] || !isCreateElementReference(call.arguments[0])) return undefined;
      const appliedArguments = call.arguments[2] ? unwrapExpression(call.arguments[2]) : null;
      if (!appliedArguments || !ts.isArrayLiteralExpression(appliedArguments)) return null;
      return appliedArguments.elements[0] ?? null;
    }
    return undefined;
  };

  const expressionIsScriptNode = (expression, seen = new Set()) => {
    const node = unwrapExpression(expression);
    if (ts.isCallExpression(node)) {
      const argument = createElementArgument(node);
      return argument !== undefined && (
        argument === null || resolveStaticString(argument)?.toLowerCase() === 'script'
      );
    }
    if (!ts.isIdentifier(node)) return false;
    const binding = bindingFor(node);
    if (!binding) return false;
    if (scriptNodeBindingCache.has(binding)) return scriptNodeBindingCache.get(binding);
    const resolved = sourceCanResolve(binding, (candidate, nextSeen) => (
      candidate.kind === 'expression' && expressionIsScriptNode(candidate.expression, nextSeen)
    ), seen);
    scriptNodeBindingCache.set(binding, resolved);
    return resolved;
  };

  const prohibitedUrlPattern = /^(?:https?:|\/\/|data:|javascript:|blob:|file:)/i;
  const containsProhibitedLiteral = (expression, seen = new Set()) => {
    const node = unwrapExpression(expression);
    if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return prohibitedUrlPattern.test(node.text.trim());
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isCallExpression(node)) {
      return false;
    }
    if (ts.isIdentifier(node)) {
      const binding = bindingFor(node);
      if (!binding || binding.sources.length === 0) return false;
      if (prohibitedLiteralBindingCache.has(binding)) return prohibitedLiteralBindingCache.get(binding);
      const resolved = sourceCanResolve(binding, (candidate, nextSeen) => (
        candidate.kind === 'expression' && containsProhibitedLiteral(candidate.expression, nextSeen)
      ), seen);
      prohibitedLiteralBindingCache.set(binding, resolved);
      return resolved;
    }
    let found = false;
    ts.forEachChild(node, (child) => {
      if (!found && containsProhibitedLiteral(child, new Set(seen))) found = true;
    });
    return found;
  };

  const enforceScriptSource = (value, receiver, context) => {
    if (!value) fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: ${context} is missing its source value`);
    const resolved = resolveStaticString(value);
    if (
      (resolved !== null && prohibitedUrlPattern.test(resolved.trim()))
      || containsProhibitedLiteral(value)
    ) {
      fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: ${context} contains a prohibited code-loading URL`);
    }
    if (resolved === null && expressionIsScriptNode(receiver)) {
      fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: ${context} uses a non-static script source`);
    }
  };

  const objectProperty = (objectLiteral, propertyName) => {
    for (const property of objectLiteral.properties) {
      if (ts.isSpreadAssignment(property)) continue;
      const name = property.name
        ? (ts.isComputedPropertyName(property.name)
          ? resolveStaticString(property.name.expression)
          : property.name.text)
        : null;
      if (name !== propertyName) continue;
      if (ts.isPropertyAssignment(property)) return property.initializer;
      if (ts.isShorthandPropertyAssignment(property)) return property.name;
    }
    return null;
  };

  const globalObjectMethodCaches = new Map();
  const isGlobalObjectMethod = (expression, objectName, methodName, seen = new Set()) => {
    const node = unwrapExpression(expression);
    const member = getMember(node);
    if (member?.property === methodName && isUnboundGlobal(unwrapExpression(member.object), objectName)) return true;
    if (!ts.isIdentifier(node)) return false;
    const binding = bindingFor(node);
    if (!binding || seen.has(binding)) return false;
    const key = `${objectName}.${methodName}`;
    if (!globalObjectMethodCaches.has(key)) globalObjectMethodCaches.set(key, new WeakMap());
    const cache = globalObjectMethodCaches.get(key);
    if (cache.has(binding)) return cache.get(binding);
    const nextSeen = new Set(seen).add(binding);
    const resolved = binding.sources.some((candidate) => (
      candidate.kind === 'expression'
        ? isGlobalObjectMethod(candidate.expression, objectName, methodName, nextSeen)
        : candidate.property === methodName && isUnboundGlobal(unwrapExpression(candidate.base), objectName)
    ));
    cache.set(binding, resolved);
    return resolved;
  };

  const arrayArguments = (expression) => {
    const node = expression ? unwrapExpression(expression) : null;
    return node && ts.isArrayLiteralExpression(node) ? [...node.elements] : null;
  };

  const normalizeInvocation = (call) => {
    const member = getMember(call.expression);
    if (member?.property === 'call') {
      return { callable: member.object, thisArg: call.arguments[0] ?? null, arguments: [...call.arguments.slice(1)] };
    }
    if (member?.property === 'apply') {
      return { callable: member.object, thisArg: call.arguments[0] ?? null, arguments: arrayArguments(call.arguments[1]) };
    }
    if (isGlobalObjectMethod(call.expression, 'Reflect', 'apply')) {
      return { callable: call.arguments[0] ?? null, thisArg: call.arguments[1] ?? null, arguments: arrayArguments(call.arguments[2]) };
    }
    return { callable: call.expression, thisArg: null, arguments: [...call.arguments] };
  };

  const verifyDynamicImport = (call) => {
    const argument = call.arguments[0];
    if (!argument) fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: dynamic import is missing a module specifier`);
    const unwrapped = unwrapExpression(argument);
    if (ts.isIdentifier(unwrapped) || ts.isTemplateExpression(unwrapped)) {
      fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: dynamic import must not use a variable or interpolated template`);
    }
    const specifier = resolveStaticString(unwrapped);
    if (specifier === null) {
      fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: dynamic import is not statically reducible`);
    }
    const lowerSpecifier = specifier.toLowerCase();
    if (
      (!specifier.startsWith('./') && !specifier.startsWith('../'))
      || ['http:', 'https:', '//', 'data:', 'javascript:', 'blob:', 'file:'].some((token) => lowerSpecifier.includes(token))
      || specifier.includes('\\')
      || /[?#\0]/.test(specifier)
    ) {
      fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: dynamic import is not an approved local relative path: ${specifier}`);
    }
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
    if (resolved.startsWith('../') || !resolved.endsWith('.js') || !outputFiles.has(resolved)) {
      fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: dynamic import is outside the verified local asset graph: ${specifier}`);
    }
  };

  const isGlobalCallable = (expression, name, seen = new Set()) => {
    const node = unwrapExpression(expression);
    if (isUnboundGlobal(node, name)) return true;
    const member = getMember(node);
    if (member?.property === name && isWindowExpression(member.object, seen)) return true;
    if (!ts.isIdentifier(node)) return false;
    const binding = bindingFor(node);
    if (!binding) return false;
    if (!globalCallableCaches.has(name)) globalCallableCaches.set(name, new WeakMap());
    const cache = globalCallableCaches.get(name);
    if (cache.has(binding)) return cache.get(binding);
    const resolved = sourceCanResolve(binding, (candidate, nextSeen) => (
      candidate.kind === 'expression' && isGlobalCallable(candidate.expression, name, nextSeen)
    ), seen);
    cache.set(binding, resolved);
    return resolved;
  };

  const verifyWorkerLikeCall = (call, name) => {
    const argument = call.arguments[0];
    if (!argument) fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: ${name} is missing a script URL`);
    const unwrapped = unwrapExpression(argument);
    const specifier = resolveStaticString(unwrapped);
    if (specifier === null || prohibitedUrlPattern.test(specifier.trim())) {
      fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: ${name} uses a remote or non-static script URL`);
    }
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
      fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: ${name} must use a verified local relative script URL`);
    }
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
    if (resolved.startsWith('../') || !resolved.endsWith('.js') || !outputFiles.has(resolved)) {
      fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: ${name} script URL is outside the verified local asset graph`);
    }
  };

  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) verifyDynamicImport(node);

      const invocation = normalizeInvocation(node);
      const invocationArguments = invocation.arguments;

      const tagArgument = createElementArgument(node);
      if (tagArgument !== undefined) {
        const tagName = tagArgument === null ? null : resolveStaticString(tagArgument);
        if (tagName === null || tagName.toLowerCase() === 'script') {
          fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: script element construction is prohibited`);
        }
      }

      const callMember = invocation.callable ? getMember(invocation.callable) : null;
      if (callMember?.property === 'setAttribute') {
        if (!invocationArguments) fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: setAttribute apply arguments are not static`);
        const attributeName = invocationArguments[0] ? resolveStaticString(invocationArguments[0]) : null;
        if (attributeName?.toLowerCase() === 'src') {
          enforceScriptSource(invocationArguments[1], callMember.object, 'setAttribute(src)');
        } else if (attributeName === null && expressionIsScriptNode(callMember.object)) {
          fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: script setAttribute name is not static`);
        }
      }

      if (invocation.callable && isGlobalObjectMethod(invocation.callable, 'Object', 'assign')) {
        if (!invocationArguments) fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: Object.assign apply arguments are not static`);
        const receiver = invocationArguments[0];
        for (const sourceObject of invocationArguments.slice(1)) {
          const unwrapped = unwrapExpression(sourceObject);
          if (!ts.isObjectLiteralExpression(unwrapped)) {
            if (receiver && expressionIsScriptNode(receiver)) {
              fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: Object.assign source for a script node is not static`);
            }
            continue;
          }
          const src = objectProperty(unwrapped, 'src');
          if (src) enforceScriptSource(src, receiver, 'Object.assign src');
        }
      }

      if (invocation.callable && isGlobalObjectMethod(invocation.callable, 'Object', 'defineProperty')) {
        const propertyName = node.arguments[1] ? resolveStaticString(node.arguments[1]) : null;
        if (propertyName?.toLowerCase() === 'src') {
          const descriptor = node.arguments[2] ? unwrapExpression(node.arguments[2]) : null;
          const value = descriptor && ts.isObjectLiteralExpression(descriptor)
            ? objectProperty(descriptor, 'value')
            : null;
          enforceScriptSource(value, node.arguments[0], 'Object.defineProperty src');
        }
      }

      if (invocation.callable && isGlobalObjectMethod(invocation.callable, 'Object', 'defineProperties')) {
        const descriptors = node.arguments[1] ? unwrapExpression(node.arguments[1]) : null;
        if (descriptors && ts.isObjectLiteralExpression(descriptors)) {
          const srcDescriptor = objectProperty(descriptors, 'src');
          const descriptor = srcDescriptor ? unwrapExpression(srcDescriptor) : null;
          const value = descriptor && ts.isObjectLiteralExpression(descriptor)
            ? objectProperty(descriptor, 'value')
            : null;
          if (srcDescriptor) enforceScriptSource(value, node.arguments[0], 'Object.defineProperties src');
        }
      }

      if (invocation.callable && isGlobalObjectMethod(invocation.callable, 'Reflect', 'set')) {
        if (!invocationArguments) fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: Reflect.set apply arguments are not static`);
        const propertyName = invocationArguments[1] ? resolveStaticString(invocationArguments[1]) : null;
        if (propertyName?.toLowerCase() === 'src') {
          enforceScriptSource(invocationArguments[2], invocationArguments[0], 'Reflect.set src');
        }
      }

      if (invocation.callable && isGlobalCallable(invocation.callable, 'eval')) {
        fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: eval is prohibited in emitted JavaScript`);
      }
      if (isGlobalCallable(node.expression, 'importScripts')) {
        for (const argument of node.arguments) verifyWorkerLikeCall({ arguments: [argument] }, 'importScripts');
      }
      for (const workerName of ['Worker', 'SharedWorker']) {
        if (isGlobalCallable(node.expression, workerName)) verifyWorkerLikeCall(node, workerName);
      }
      if (invocation.callable && isGlobalCallable(invocation.callable, 'Function')) {
        const values = (invocationArguments ?? []).map((argument) => resolveStaticString(argument));
        const remoteSourcePattern = /(?:https?:|\/\/|data:|javascript:|blob:|file:|\bimport\s*\(|\bimportScripts\s*\(|\beval\s*\(|createElement\s*\(|\.src\s*=)/i;
        if (!invocationArguments || values.some((value) => value === null) || values.some((value) => remoteSourcePattern.test(value))) {
          fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: Function constructor contains non-static or code-loading source`);
        }
      }
    }

    if (ts.isNewExpression(node)) {
      for (const workerName of ['Worker', 'SharedWorker']) {
        if (isGlobalCallable(node.expression, workerName)) verifyWorkerLikeCall(node, workerName);
      }
      if (isGlobalCallable(node.expression, 'Function')) {
        const argumentsList = node.arguments ?? [];
        const values = argumentsList.map((argument) => resolveStaticString(argument));
        const remoteSourcePattern = /(?:https?:|\/\/|data:|javascript:|blob:|file:|\bimport\s*\(|\bimportScripts\s*\(|\beval\s*\(|createElement\s*\(|\.src\s*=)/i;
        if (values.some((value) => value === null) || values.some((value) => remoteSourcePattern.test(value))) {
          fail('DYNAMIC_EXTERNAL_SCRIPT', `${file}: Function constructor contains non-static or code-loading source`);
        }
      }
    }

    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const target = getMember(node.left);
      if (target?.property.toLowerCase() === 'src') {
        enforceScriptSource(node.right, target.object, 'src assignment');
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
};

// ---------------------------------------------------------------------------
// SEO route and metadata contract.
//
// Every defect this asserts against was live in production at once: no
// canonical anywhere, a sitemap advertising a page that had been deleted, a
// JSON-LD component that was never imported and could not have survived the
// prerender even if it had been, a meta keywords tag, and an H1 whose two
// halves had fused because JSX drops whitespace containing a newline. They are
// invisible in a browser and only a crawler pays for them, which is exactly
// the class of defect that needs a build gate rather than review.
const CANONICAL_ORIGIN = 'https://www.tempodelay.tech';
const CANONICAL_URL = `${CANONICAL_ORIGIN}/`;
const ORGANIZATION_ID = 'https://www.studiozio.tech/#organization';

const singleTag = (html, pattern, contract, label) => {
  const found = [...html.matchAll(pattern)];
  if (found.length !== 1) fail(contract, `expected exactly one ${label}, found ${found.length}`);
  return found[0];
};

const verifySeoContract = async (rootDirectory, indexHtml) => {
  // -- one of each head element that identifies the page -------------------
  const title = singleTag(indexHtml, /<title>([^<]*)<\/title>/gi, 'SEO_HEAD', '<title>')[1].trim();
  if (title.length < 20 || title.length > 65) {
    fail('SEO_HEAD', `title should read as a full result line, 20-65 chars; got ${title.length}: ${title}`);
  }
  if (!title.startsWith('StudioZIO ')) {
    fail('SEO_HEAD', `title must lead with the brand -- "Tempo Delay" alone collides with another vendor's plug-in: ${title}`);
  }
  const description = singleTag(indexHtml, /<meta\s+name="description"\s+content="([^"]*)"\s*\/?>/gi, 'SEO_HEAD', 'meta description')[1];
  if (description.length < 70 || description.length > 165) {
    fail('SEO_HEAD', `meta description should be 70-165 chars; got ${description.length}`);
  }

  // -- canonical must be the final 200 URL, not a redirect ------------------
  const canonical = singleTag(indexHtml, /<link\s+rel="canonical"\s+href="([^"]*)"\s*\/?>/gi, 'SEO_CANONICAL', 'rel=canonical')[1];
  if (canonical !== CANONICAL_URL) {
    fail('SEO_CANONICAL', `canonical must be exactly ${CANONICAL_URL}; got ${canonical}`);
  }

  // -- social cards, both complete -----------------------------------------
  for (const [pattern, label] of [
    [/<meta\s+property="og:title"/gi, 'og:title'],
    [/<meta\s+property="og:description"/gi, 'og:description'],
    [/<meta\s+property="og:url"/gi, 'og:url'],
    [/<meta\s+property="og:image"/gi, 'og:image'],
    [/<meta\s+name="twitter:card"/gi, 'twitter:card'],
    [/<meta\s+name="twitter:title"/gi, 'twitter:title'],
    [/<meta\s+name="twitter:description"/gi, 'twitter:description'],
    [/<meta\s+name="twitter:image"/gi, 'twitter:image'],
  ]) singleTag(indexHtml, pattern, 'SEO_SOCIAL', label);

  const ogUrl = /<meta\s+property="og:url"\s+content="([^"]*)"/i.exec(indexHtml)[1];
  if (ogUrl !== canonical) fail('SEO_SOCIAL', `og:url (${ogUrl}) must equal the canonical (${canonical})`);

  // Every social image must be a file this build actually produced, so a card
  // can never point at an asset that exists on no origin of ours.
  for (const match of indexHtml.matchAll(/<meta\s+(?:property="og:image"|name="twitter:image")\s+content="([^"]*)"/gi)) {
    const url = match[1];
    if (!url.startsWith(`${CANONICAL_ORIGIN}/`)) fail('SEO_SOCIAL', `social image must be self-hosted: ${url}`);
    const relative = url.slice(CANONICAL_ORIGIN.length + 1);
    try {
      await readFile(path.join(rootDirectory, relative));
    } catch {
      fail('SEO_SOCIAL', `social image is not in the build output: ${relative}`);
    }
  }

  // -- forbidden tags -------------------------------------------------------
  if (/<meta\s+name="keywords"/i.test(indexHtml)) {
    fail('SEO_HEAD', 'meta keywords is ignored by every engine and forbidden across this estate');
  }
  if (/<meta\s+name="robots"[^>]*noindex/i.test(indexHtml)) {
    fail('SEO_HEAD', 'the production document must not carry noindex');
  }

  // -- exactly one H1, and its text must not have fused across a JSX newline -
  const h1 = singleTag(indexHtml, /<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, 'SEO_HEADINGS', '<h1>');
  const h1Text = h1[1].replace(/<[^>]+>/g, '').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim();
  if (h1Text.length < 10) fail('SEO_HEADINGS', `h1 text is too short to be real: "${h1Text}"`);
  const fused = /[a-z0-9][,.;:!?][A-Za-z]/.exec(h1Text);
  if (fused) {
    fail(
      'SEO_HEADINGS',
      `h1 lost a space after punctuation -- JSX drops whitespace containing a newline, so put {' '} between the text and the next element: "${h1Text}"`,
    );
  }

  // -- structured data must be present, parse, and agree with the page -------
  const ldBlocks = [...indexHtml.matchAll(/<script\s+type="application\/ld\+json"\s*>([\s\S]*?)<\/script>/gi)];
  if (ldBlocks.length !== 1) {
    fail('SEO_STRUCTURED_DATA', `expected exactly one JSON-LD block in the prerendered document, found ${ldBlocks.length}`);
  }
  let graph;
  try {
    graph = JSON.parse(ldBlocks[0][1]);
  } catch (error) {
    fail('SEO_STRUCTURED_DATA', `JSON-LD does not parse: ${error instanceof Error ? error.message : String(error)}`);
  }
  const nodes = graph['@graph'] ?? [graph];
  const byType = new Map(nodes.map((node) => [node['@type'], node]));
  for (const type of ['Organization', 'WebSite', 'SoftwareApplication']) {
    if (!byType.has(type)) fail('SEO_STRUCTURED_DATA', `JSON-LD is missing a ${type} node`);
  }
  const org = byType.get('Organization');
  if (org['@id'] !== ORGANIZATION_ID) {
    fail('SEO_STRUCTURED_DATA', `Organization @id must be the shared estate id ${ORGANIZATION_ID}; got ${org['@id']}`);
  }
  const app = byType.get('SoftwareApplication');
  if (app.applicationCategory !== 'MultimediaApplication') {
    fail('SEO_STRUCTURED_DATA', `applicationCategory must be a value Google supports; got ${app.applicationCategory}`);
  }
  if (app.aggregateRating || app.review) {
    fail('SEO_STRUCTURED_DATA', 'no ratings or reviews exist for this product; publishing them would be fabricated');
  }
  // The version in the graph is the version on the page. Drift here is how a
  // structured-data claim starts contradicting what a visitor is told.
  if (!indexHtml.includes(app.softwareVersion)) {
    fail('SEO_STRUCTURED_DATA', `softwareVersion ${app.softwareVersion} appears nowhere in the visible document`);
  }
  if (!indexHtml.includes(app.downloadUrl)) {
    fail('SEO_STRUCTURED_DATA', 'JSON-LD downloadUrl is not the URL the page actually links');
  }

  // The parameter manifest states a version too, and nothing on the page
  // renders it -- which is how it drifted to 4.0.2 while the installer, the
  // JSON-LD and twelve places in the copy all said 4.0.1. Tie the chain
  // together: apvts.json is written by parse_td_params.py from the plug-in's
  // own VERSION file, parameters.ts is generated from apvts.json, and the graph
  // is what the page publishes. All three describe one build or the build is
  // not the one being described.
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const manifest = JSON.parse(
    await readFile(path.join(repoRoot, 'src/data/apvts.json'), 'utf8'),
  );
  const generated = await readFile(path.join(repoRoot, 'src/data/parameters.ts'), 'utf8');
  const generatedVersion = generated.match(/PLUGIN_VERSION = "([^"]+)"/)?.[1];
  if (generatedVersion !== manifest.pluginVersion) {
    fail(
      'PLUGIN_VERSION',
      `src/data/parameters.ts says ${generatedVersion} but src/data/apvts.json, which it is `
      + `generated from, says ${manifest.pluginVersion}. Re-run tools/build_td_params.py`,
    );
  }
  if (manifest.pluginVersion !== app.softwareVersion) {
    fail(
      'PLUGIN_VERSION',
      `the parameter manifest is for ${manifest.pluginVersion} but the page publishes `
      + `${app.softwareVersion}. One of the two describes a build that is not shipping`,
    );
  }

  const price = app.offers?.price;
  if (price !== '0') fail('SEO_STRUCTURED_DATA', `offers.price must state the real price; got ${price}`);

  // -- sitemap: only indexable, self-hosted, 200 URLs -----------------------
  const sitemap = await readFile(path.join(rootDirectory, 'sitemap.xml'), 'utf8');
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/gi)].map((match) => match[1].trim());
  if (locs.length === 0) fail('SEO_SITEMAP', 'sitemap declares no URLs');
  for (const loc of locs) {
    if (!loc.startsWith(`${CANONICAL_ORIGIN}/`)) fail('SEO_SITEMAP', `sitemap URL is off-origin: ${loc}`);
  }
  if (locs.length !== 1 || locs[0] !== CANONICAL_URL) {
    fail(
      'SEO_SITEMAP',
      `this site is one document, so the sitemap must list exactly ${CANONICAL_URL} and nothing else -- a deleted or redirecting path here advertises a non-canonical URL. Found: ${locs.join(', ')}`,
    );
  }
  if (/<(?:priority|changefreq)>/i.test(sitemap)) {
    fail('SEO_SITEMAP', 'priority and changefreq are ignored by Google; drop them rather than implying they do something');
  }

  // -- robots.txt must point at the sitemap and be plain text ---------------
  const robots = await readFile(path.join(rootDirectory, 'robots.txt'), 'utf8');
  if (!robots.includes(`Sitemap: ${CANONICAL_ORIGIN}/sitemap.xml`)) {
    fail('SEO_ROBOTS', 'robots.txt must declare the absolute sitemap URL');
  }
  if (/Disallow:\s*\/\s*$/m.test(robots)) fail('SEO_ROBOTS', 'robots.txt disallows the whole site');

  // -- the 404 document must exist and must not masquerade as a page --------
  const notFound = await readFile(path.join(rootDirectory, '404.html'), 'utf8');
  if (/rel="canonical"/i.test(notFound)) {
    fail('SEO_ROUTING', '404.html must not carry a canonical -- it would invite consolidation onto an error page');
  }
  if (!/<title>/i.test(notFound)) fail('SEO_ROUTING', '404.html has no title');

  console.log(
    `SEO_CONTRACT_PASS canonical=${canonical} title=${title.length}c description=${description.length}c `
    + `jsonld=${nodes.length}nodes sitemap=${locs.length}url h1="${h1Text.slice(0, 48)}"`,
  );
};

const verifyOutput = async (requestedDirectory) => {
  const rootDirectory = path.resolve(requestedDirectory);
  let rootMetadata;
  try {
    rootMetadata = await lstat(rootDirectory);
  } catch {
    fail('STRUCTURAL_OUTPUT', `output root does not exist: ${rootDirectory}`);
  }
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
    fail('STRUCTURAL_OUTPUT', `output root must be a regular directory: ${rootDirectory}`);
  }

  const { files, directories } = await listOutput(rootDirectory);
  const indexFiles = files.filter((file) => file === 'index.html');
  if (indexFiles.length !== 1) {
    fail('STRUCTURAL_OUTPUT', `expected exactly one index.html, found ${indexFiles.length}`);
  }

  for (const directory of directories) {
    if (
      directory !== 'assets'
      && directory !== 'assets/fonts'
      && directory !== 'audio'
      && directory !== 'images'
    ) {
      fail('OUTPUT_ALLOWLIST', `unexpected directory: ${directory}`);
    }
  }

  const isSidecar = (file) =>
    fontAssetPattern.test(file)
    || staticRootPattern.test(file)
    || audioAssetPattern.test(file)
    || imageAssetPattern.test(file);
  const fontFiles = files.filter((file) => fontAssetPattern.test(file));
  const applicationFiles = files.filter((file) => !isSidecar(file));

  for (const file of applicationFiles) {
    if (file === 'index.html') continue;
    if (!file.startsWith('assets/index-') || !/\.(?:js|css)$/.test(file)) {
      fail('OUTPUT_ALLOWLIST', `unexpected output file: ${file}`);
    }
    verifyFingerprint(file, file.endsWith('.js') ? 'js' : 'css');
  }

  for (const file of fontFiles.filter((candidate) => candidate.endsWith('.woff2'))) {
    const header = (await readFile(path.join(rootDirectory, file))).subarray(0, 4);
    if (!header.equals(woff2Signature)) {
      fail('OUTPUT_ALLOWLIST', `self-hosted font is not a WOFF2 payload: ${file}`);
    }
  }

  // An image that is not the format its extension claims either fails to
  // decode or decodes as something else entirely, so check the bytes.
  for (const file of files.filter((candidate) => imageAssetPattern.test(candidate))) {
    const header = await readFile(path.join(rootDirectory, file));
    if (file.endsWith('.png')) {
      if (header.length < pngSignature.length || !header.subarray(0, 8).equals(pngSignature)) {
        fail('OUTPUT_ALLOWLIST', `interface capture is not a PNG payload: ${file}`);
      }
    } else if (
      header.length < 12
      || !header.subarray(0, 4).equals(riffSignature)
      || !header.subarray(8, 12).equals(webpFormType)
    ) {
      fail('OUTPUT_ALLOWLIST', `interface capture is not a WebP payload: ${file}`);
    }
  }

  // The build inlines the stylesheet into the document, so a .css file in the
  // output means the prerender step did not run and the document is still
  // waiting on a separate request before it can paint.
  const jsFiles = files.filter((file) => file.endsWith('.js'));
  const cssFiles = files.filter((file) => file.endsWith('.css'));
  if (cssFiles.length !== 0) {
    fail('STRUCTURAL_OUTPUT', `stylesheet must be inlined into the document; found ${cssFiles.join(', ')}`);
  }
  if (jsFiles.length !== 1 || applicationFiles.length !== 2) {
    fail(
      'STRUCTURAL_OUTPUT',
      `expected index.html plus one fingerprinted JS file; found ${applicationFiles.join(', ') || 'no files'}`,
    );
  }

  const indexPath = path.join(rootDirectory, 'index.html');
  const indexHtml = await readFile(indexPath, 'utf8');

  await verifySeoContract(rootDirectory, indexHtml);
  await verifyEarlyAccessForms(indexHtml);
  const scriptTags = [...indexHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
    .map((match) => ({ attributes: parseAttributes(match[1]), content: match[2] }));
  const linkTags = [...indexHtml.matchAll(/<link\b([^>]*)>/gi)]
    .map((match) => ({ attributes: parseAttributes(match[1]) }));

  if (scriptTags.length !== countMatches(indexHtml, /<script\b/gi)) {
    fail('HTML_ASSET_RESOLUTION', 'found an unparseable or unterminated script element');
  }

  const externalScripts = scriptTags.filter(({ attributes }) => {
    const source = attributes.get('src');
    return source !== undefined && isExternalReference(source);
  });
  if (externalScripts.length !== 1) {
    fail('THIRD_PARTY_SCRIPT_POLICY', `expected exactly one external script (GA4), found ${externalScripts.length}`);
  }

  const googleTagScript = externalScripts[0];
  const googleTagSource = googleTagScript.attributes.get('src');
  verifyOfficialGoogleTagUrl(googleTagSource);
  if (!googleTagScript.attributes.has('async')) {
    fail('GA4_EXACTNESS', `official Google tag script is not async: ${googleTagSource}`);
  }
  if (googleTagScript.content.trim() !== '') {
    fail('GA4_EXACTNESS', 'external Google tag script element must not contain inline code');
  }

  const localScriptReferences = [];
  for (const { attributes } of scriptTags) {
    const source = attributes.get('src');
    if (source === undefined || isExternalReference(source)) continue;
    const resolved = await normalizeLocalReference(source, rootDirectory, `script src=${source}`);
    if (attributes.get('type')?.toLowerCase() !== 'module') {
      fail('FINGERPRINT_CONTRACT', `first-party script must be type=module: ${resolved.normalized}`);
    }
    verifyFingerprint(resolved.normalized, 'js');
    localScriptReferences.push(resolved);
  }
  if (localScriptReferences.length !== 1) {
    fail('STRUCTURAL_OUTPUT', `expected exactly one first-party module script, found ${localScriptReferences.length}`);
  }

  const linkAssetReferences = [];
  for (const { attributes } of linkTags) {
    const relations = (attributes.get('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const preloadType = (attributes.get('as') ?? '').toLowerCase();
    const isAssetLink = relations.some((relation) => ['icon', 'manifest', 'modulepreload', 'preload', 'stylesheet'].includes(relation));
    if (!isAssetLink) continue;
    const reference = attributes.get('href');
    if (reference === undefined) fail('HTML_ASSET_RESOLUTION', `asset link is missing href (rel=${relations.join(' ')})`);
    if (isExternalReference(reference)) {
      if (relations.includes('modulepreload') || relations.includes('stylesheet') || preloadType === 'script' || preloadType === 'style') {
        fail('THIRD_PARTY_SCRIPT_POLICY', `external runtime asset is not approved: ${reference}`);
      }
      continue;
    }
    const resolved = await normalizeLocalReference(reference, rootDirectory, `link href=${reference}`);
    const expectsJavaScript = relations.includes('modulepreload') || preloadType === 'script';
    const expectsCss = relations.includes('stylesheet') || preloadType === 'style';
    if (expectsJavaScript) verifyFingerprint(resolved.normalized, 'js');
    if (expectsCss) verifyFingerprint(resolved.normalized, 'css');
    if (!expectsJavaScript && !expectsCss) {
      fail('OUTPUT_ALLOWLIST', `unapproved linked static asset: ${resolved.normalized}`);
    }
    linkAssetReferences.push({ ...resolved, kind: expectsJavaScript ? 'js' : 'css' });
  }
  if (linkAssetReferences.length !== 0) {
    fail(
      'STRUCTURAL_OUTPUT',
      `expected no local asset links — the stylesheet is inlined — found ${linkAssetReferences.map(({ normalized }) => normalized).join(', ')}`,
    );
  }

  // Exactly one first-party <style>, carrying the whole design system. More
  // than one means something injected styles the build did not produce.
  const styleTags = [...indexHtml.matchAll(/<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi)]
    .map((match) => ({ attributes: parseAttributes(match[1]), content: match[2] }));
  if (styleTags.length !== 1) {
    fail('STRUCTURAL_OUTPUT', `expected exactly one inline stylesheet, found ${styleTags.length}`);
  }
  const inlineStyle = styleTags[0].content;
  if (inlineStyle.trim().length === 0) {
    fail('STRUCTURAL_OUTPUT', 'the inline stylesheet is empty');
  }
  // CSS cannot execute, but it can still reach out. Keep it first-party.
  for (const pattern of [/@import\b/i, /url\(\s*['"]?\s*(?:https?:)?\/\//i, /javascript:/i, /expression\s*\(/i]) {
    if (pattern.test(inlineStyle)) {
      fail('THIRD_PARTY_SCRIPT_POLICY', `inline stylesheet reaches outside the origin: ${pattern}`);
    }
  }

  const referencedPaths = [...localScriptReferences, ...linkAssetReferences].map(({ normalized }) => normalized);
  if (new Set(referencedPaths).size !== referencedPaths.length) {
    fail('HTML_ASSET_RESOLUTION', `duplicate first-party asset reference: ${referencedPaths.join(', ')}`);
  }
  const unreferencedAssets = [...jsFiles, ...cssFiles].filter((file) => !referencedPaths.includes(file));
  if (unreferencedAssets.length > 0) {
    fail('HTML_ASSET_RESOLUTION', `unreferenced output asset: ${unreferencedAssets.join(', ')}`);
  }

  // Static font payload is validated structurally above and deliberately kept
  // out of the executable-content scan below.
  const textAssets = await Promise.all(applicationFiles.map(async (file) => ({
    file,
    text: await readFile(path.join(rootDirectory, file), 'utf8'),
  })));
  const forbiddenPatterns = [
    ['@babel/standalone', /@babel\/standalone/i],
    ['babel standalone', /babel[\s_-]+standalone/i],
    ['text/babel', /text\/babel/i],
    ['text/jsx', /text\/jsx/i],
    ['Tailwind CDN', /cdn\.tailwindcss\.com/i],
    ['raw source path', /(?:^|["'`(])\/?src\/[A-Za-z0-9_./-]+\.(?:tsx?|jsx)(?:[?"'`)])/im],
    ['JSX/TSX browser compilation', /(?:browser|runtime)[ -]compil(?:e|ation)[\s\S]{0,40}(?:jsx|tsx)|(?:jsx|tsx)[\s\S]{0,40}(?:browser|runtime)[ -]compil(?:e|ation)/i],
    ['external React runtime URL', /https?:\/\/[^\s"'<>`]*(?:react-dom|react)(?:[@./-]|%2f)/i],
  ];

  for (const { file, text } of textAssets) {
    for (const [label, expression] of forbiddenPatterns) {
      const match = text.match(expression);
      if (match) fail('RUNTIME_TOOL_REJECTION', `${label} found in ${file}: ${match[0]}`);
    }
  }

  const outputFileSet = new Set(applicationFiles);
  for (const { file, text } of textAssets.filter(({ file: asset }) => asset.endsWith('.js'))) {
    verifyJavaScriptSemantics(file, text, outputFileSet);
  }

  /* A JSON-LD block is a <script> the browser never executes -- it is a data
     island, and the SEO contract above has already parsed it and checked its
     contents. Excluding it by exact type keeps this assertion about what it
     was always about: exactly one inline EXECUTABLE script, the GA4
     initializer. Anything with a different type, or no type, still counts. */
  const isStructuredData = ({ attributes }) => attributes.get('type') === 'application/ld+json';
  const inlineScripts = scriptTags.filter(({ attributes }) => !attributes.has('src'));
  const nonEmptyInlineScripts = inlineScripts
    .filter((tag) => !isStructuredData(tag))
    .filter(({ content }) => content.trim() !== '');
  if (nonEmptyInlineScripts.length !== 1) {
    fail('GA4_EXACTNESS', `expected exactly one non-empty inline GA4 initializer, found ${nonEmptyInlineScripts.length}`);
  }
  const gaInitializer = nonEmptyInlineScripts[0].content;

  await verifyPolicyPinsInitializer(gaInitializer);

  const semanticContracts = [
    ['dataLayer initialization', /window\s*\.\s*dataLayer\s*=\s*window\s*\.\s*dataLayer\s*\|\|\s*\[\s*\]\s*;?/g],
    ['gtag function definition', /function\s+gtag\s*\(\s*\)\s*\{\s*dataLayer\s*\.\s*push\s*\(\s*arguments\s*\)\s*;?\s*\}/g],
    ['gtag js initialization', /gtag\s*\(\s*(['"])js\1\s*,\s*new\s+Date\s*\(\s*\)\s*\)\s*;?/g],
    // The config call carries a second argument now, so this matches the call
    // up to the measurement id rather than through its closing paren. The id
    // stays pinned; what follows it is checked by the linker contract below,
    // which is a stronger assertion than "the call ends here" ever was.
    ['approved GA4 config', new RegExp(`gtag\\s*\\(\\s*(['"])config\\1\\s*,\\s*(['"])${measurementId}\\2`, 'g')],
    ['cross-domain linker', /linker\s*:\s*\{\s*domains\s*:/g],
  ];
  for (const [label, expression] of semanticContracts) {
    const occurrences = countMatches(gaInitializer, expression);
    if (occurrences !== 1) fail('GA4_EXACTNESS', `${label} must occur exactly once; found ${occurrences}`);
  }

  /* A linker that lists five of the six hosts is worse than none: the missing
     host silently keeps starting fresh sessions and blaming its predecessor,
     and the gap is invisible in reporting because the other five look right. */
  for (const domain of networkDomains) {
    if (!gaInitializer.includes(`'${domain}'`)) {
      fail('GA4_EXACTNESS', `the cross-domain linker omits ${domain}; that host would start a new session on arrival`);
    }
  }
  if (!/accept_incoming\s*:\s*true/.test(gaInitializer)) {
    fail('GA4_EXACTNESS', 'the linker must accept an incoming client id, or the hop is only measured one way');
  }

  /* DebugView is opt-in, and both halves of that matter. Without the opt-in
     the screen stays empty however many events arrive, which reads as broken
     measurement and is not -- that is exactly how this was found: the runbook
     said to append `?_dbg=1`, nothing appeared, and the conclusion drawn was
     that GA4 was receiving nothing. It was; only the debug screen was blind.
     With the flag left on unconditionally the opposite happens: every real
     visitor is reported as debug traffic, which GA4 treats differently in
     reporting, and that loss is silent. */
  for (const required of ['_dbg', 'debug_mode']) {
    if (!gaInitializer.includes(required)) {
      fail('GA4_EXACTNESS', `the initializer no longer wires up DebugView; ${required} is missing`);
    }
  }
  /* Match the shape, not just the value: `debug_mode: true` inside the config
     literal and `CONFIG.debug_mode = true` after it are both ways to leave it
     on, and a check written for the first form let the second through when it
     was tried. Every line that switches it on must be the guarded one. */
  for (const line of gaInitializer.split('\n')) {
    if (!line.includes('debug_mode') || !/\btrue\b/.test(line)) continue;
    if (line.includes('studioZioDebug)')) continue;
    fail('GA4_EXACTNESS', `debug_mode is switched on outside the opt-in guard, so every real visitor would be reported as debug traffic: ${line.trim()}`);
  }

  /* The banner and the privacy policy both say ad personalisation is always
     off, so no consent call may set it to anything but 'denied'. And
     traffic_type marks a visit as the owner's, which the property's data
     filter then drops for good: set outside its guard, it would delete real
     visitors from the reports. */
  for (const [name, source] of [['inline initializer', gaInitializer]]) {
    const lines = source.split('\n');
    if (!lines.some((line) => line.includes('ad_personalization:'))) fail('GA4_EXACTNESS', `${name}: no longer states ad_personalization`);
    for (const line of lines) {
      if (line.includes('ad_personalization:') && !line.includes("ad_personalization: 'denied'")) {
        fail('GA4_EXACTNESS', `${name}: ad personalisation must stay off: ${line.trim()}`);
      }
      if (/traffic_type\s*[:=]/.test(line) && !line.includes('if (studioZioInternal)')) {
        fail('GA4_EXACTNESS', `${name}: traffic_type is set outside the opt-in guard, so real visitors would be filtered out: ${line.trim()}`);
      }
    }
  }

  /* The parameter reference has to agree with the plug-in it documents.
     It did not: every one of its 32 parameter ids was invented, 18 of 32
     carried a wrong range or default, both note-division lists were in reverse
     order under labels the plug-in does not use, and Diffusion was published as
     a 0-100% knob when the plug-in has an on/off switch. None of that shows on
     the rendered page -- it reads as authoritative either way -- so it is
     asserted here against the manifest tools/parse_td_params.py extracts from
     the plug-in source. */
  const apvts = JSON.parse(await readFile(new URL('../src/data/apvts.json', import.meta.url), 'utf8'));
  if (!indexHtml.includes(apvts.pluginVersion)) {
    fail('PARAMETER_MANIFEST', `the manifest documents plug-in ${apvts.pluginVersion}, which the page never states`);
  }
  const documentedIds = new Set(apvts.parameters.map((parameter) => parameter.id));
  const missingParameters = [...documentedIds].filter((id) => !indexHtml.includes(id));
  if (missingParameters.length > 0) {
    fail('PARAMETER_MANIFEST', `the page omits ${missingParameters.length} of the plug-in's parameters: ${missingParameters.slice(0, 5).join(', ')}`);
  }
  /* An id on the page the plug-in does not have is the exact shape of the
     defect this guard exists for, so it fails too rather than passing quietly. */
  const renderedIds = [...indexHtml.matchAll(/class="p-id">([^<]+)</g)].map((match) => match[1]);
  if (renderedIds.length !== apvts.parameterCount) {
    fail('PARAMETER_MANIFEST', `the page lists ${renderedIds.length} parameters; the plug-in has ${apvts.parameterCount}`);
  }
  const strayIds = renderedIds.filter((id) => !documentedIds.has(id));
  if (strayIds.length > 0) {
    fail('PARAMETER_MANIFEST', `the page documents ${[...new Set(strayIds)].join(', ')}, which the plug-in does not have`);
  }
  if (new Set(renderedIds).size !== apvts.parameterCount) {
    fail('PARAMETER_MANIFEST', 'each parameter must have exactly one visible row');
  }

  // Check the rendered values, not just IDs or the generated TypeScript.
  // A complete manifest previously passed while the UI omitted every range.
  const units = {
    bpm_manual: 'BPM', delay_ms_left: 'ms', delay_ms_right: 'ms',
    feedback_left_pct: '%', feedback_right_pct: '%', hp_filter_hz: 'Hz', lp_filter_hz: 'Hz',
    feedback_saturation_pct: '%', width_pct: '%', mix_pct: '%',
    modulation_depth_pct: '%', modulation_rate_hz: 'Hz', modulation_stereo_pct: '%',
    ducking_amount_pct: '%', ducking_attack_ms: 'ms', ducking_release_ms: 'ms',
    input_trim_db: 'dB', wet_gain_db: 'dB', output_trim_db: 'dB',
  };
  const rows = [...indexHtml.matchAll(/<button\b[^>]*class="param-row"[^>]*>([\s\S]*?)<\/button>/g)]
    .map((match) => match[1].replace(/<!--[\s\S]*?-->/g, ''));
  for (const parameter of apvts.parameters) {
    const row = rows.find((html) => html.includes(`class="p-id">${parameter.id}<`));
    if (!row) fail('PARAMETER_VALUES', `missing visible row for ${parameter.id}`);
    const value = row.match(/class="p-val">([^<]+)</)?.[1];
    const range = row.match(/class="p-range p-id block">([^<]+)</)?.[1];
    const expectedDefault = parameter.type === 'bool' ? (parameter.default ? 'On' : 'Off')
      : parameter.type === 'choice' ? parameter.choices[parameter.default]
      : `${parameter.default} ${units[parameter.id]}`;
    const expectedRange = parameter.type === 'bool' ? 'Range: Off / On'
      : parameter.type === 'choice' ? `${parameter.choices.length} options`
      : `Range: ${parameter.min} – ${parameter.max} ${units[parameter.id]}`;
    if (parameter.type === 'float' && !units[parameter.id]) {
      fail('PARAMETER_VALUES', `unknown unit for ${parameter.id}`);
    }
    if (value !== `Default: ${expectedDefault}` || range !== expectedRange) {
      fail('PARAMETER_VALUES', `${parameter.id}: expected Default: ${expectedDefault}; ${expectedRange}, got ${value}; ${range}`);
    }
  }

  const outputText = textAssets.map(({ text }) => text).join('\n');
  const gtagCommands = [...outputText.matchAll(/\bgtag\s*\(\s*(['"])([^'"]+)\1/g)].map((match) => match[2]);
  /* This used to allow js and config and nothing else, which was right while
     the site measured no conversions. It now also allows event and consent:
     event names are fixed by src/analytics.ts, while consent is the shared
     Consent Mode v2 update emitted by the footer choice. What the contract is
     actually for — no ad-tech, no identifiers, no second tag — is unchanged
     and asserted below. */
  const commandTally = gtagCommands.reduce((counts, command) => {
    counts[command] = (counts[command] ?? 0) + 1;
    return counts;
  }, Object.create(null));
  if (commandTally.js !== 1 || commandTally.config !== 1) {
    fail('GA4_EXACTNESS', `exactly one js and one config call are required; found ${gtagCommands.join(', ') || 'none'}`);
  }
  const unapprovedCommand = gtagCommands.find((command) => !['js', 'config', 'event', 'consent'].includes(command));
  if (unapprovedCommand) {
    fail('GA4_EXACTNESS', `only js, config, event and consent calls are permitted; found ${unapprovedCommand}`);
  }
  /* Every approved event must still be reachable in the build. Losing one is
     silent: the report simply stops filling in, and nothing distinguishes that
     from nobody having clicked. */
  /* Quoted with any of the three delimiters: the minifier rewrites '' and ""
     as template literals, so a check that only knew about quotes reported the
     conversions missing from a build that reports them fine. */
  const quoted = (value) => ["'", '"', '`'].some((q) => outputText.includes(`${q}${value}${q}`));
  for (const eventName of approvedEvents) {
    if (!quoted(eventName)) {
      fail('GA4_EXACTNESS', `the ${eventName} conversion is no longer reported anywhere in the build`);
    }
  }
  /* Two shapes of rogue event, and they need different tests.

     A name passed straight to gtag is readable at the call: gtag('event',
     'probe'). The site's own events never look like this — analytics.ts passes
     the name as a variable — so any literal here is something else's, whatever
     it is called. This is the check that catches an injected or hand-added tag.

     A name added through analytics.ts has no literal at the gtag call, only at
     the call site, so it is caught by shape instead. Between them, an
     unapproved conversion cannot reach the build by either route. */
  const literalEventNames = [...outputText.matchAll(/\bgtag\s*\(\s*(['"`])event\1\s*,\s*(['"`])([^'"`]+)\2/g)]
    .map((match) => match[3]);
  const strayLiteral = literalEventNames.find((name) => !approvedEvents.includes(name));
  if (strayLiteral) {
    fail('GA4_EXACTNESS', `gtag reports ${strayLiteral}, which is not on the approved event list`);
  }
  const strayEventName = [...outputText.matchAll(/(['"`])([a-z][a-z0-9]*_(?:click|toggle|submit|view|play))\1/g)]
    .map((match) => match[2])
    .find((name) => !approvedEvents.includes(name));
  if (strayEventName) {
    fail('GA4_EXACTNESS', `${strayEventName} is measured but not on the approved event list`);
  }
  if (countMatches(outputText, /(?:window\s*\.\s*)?dataLayer\s*=/g) !== 1) {
    fail('GA4_EXACTNESS', 'unexpected dataLayer initialization detected');
  }
  if (countMatches(outputText, /dataLayer\s*\.\s*push\s*\(/g) !== 1) {
    fail('GA4_EXACTNESS', 'unexpected dataLayer push detected');
  }

  const measurementIds = [...outputText.matchAll(/\bG-[A-Z0-9]+\b/g)].map((match) => match[0]);
  if (measurementIds.length !== 2 || measurementIds.some((id) => id !== measurementId)) {
    fail('GA4_EXACTNESS', `expected exactly two references to ${measurementId} and no other GA4 IDs; found ${measurementIds.join(', ') || 'none'}`);
  }
  if (/\bGTM-[A-Z0-9-]+\b/i.test(outputText)) fail('GA4_EXACTNESS', 'Google Tag Manager container ID found');
  if (/\bAW-[A-Z0-9-]+\b/i.test(outputText)) fail('GA4_EXACTNESS', 'Google Ads ID found');
  if (countMatches(outputText, /www\.googletagmanager\.com/gi) !== 1) {
    fail('GA4_EXACTNESS', 'alternate or duplicate Google tag host reference found');
  }
  const unapprovedTrackingToken = outputText.match(/\b(?:remarketing|user_id|ecommerce|send_to|allow_ad_personalization_signals|google_signals|ads_data_redaction)\b/i);
  if (unapprovedTrackingToken) {
    fail('GA4_EXACTNESS', `unapproved tracking configuration found: ${unapprovedTrackingToken[0]}`);
  }
  const unapprovedTrackingHost = outputText.match(
    /(?:google-analytics\.com|analytics\.google\.com|doubleclick\.net|googlesyndication\.com|connect\.facebook\.net|segment\.(?:com|io)|mixpanel\.com)/i,
  );
  if (unapprovedTrackingHost) {
    fail('THIRD_PARTY_SCRIPT_POLICY', `unapproved tracking dependency found: ${unapprovedTrackingHost[0]}`);
  }

  const jsGzipBytes = localScriptReferences.reduce((total, { normalized }) => {
    const asset = textAssets.find(({ file }) => file === normalized);
    return total + gzipSync(Buffer.from(asset.text)).byteLength;
  }, 0);
  const cssGzipBytes = gzipSync(Buffer.from(inlineStyle)).byteLength;

  if (jsGzipBytes > jsBudgetBytes) {
    fail('GZIP_BUDGET', `initial first-party JS is ${jsGzipBytes} bytes; budget is ${jsBudgetBytes} bytes`);
  }
  if (cssGzipBytes > cssBudgetBytes) {
    fail('GZIP_BUDGET', `initial first-party CSS is ${cssGzipBytes} bytes; budget is ${cssBudgetBytes} bytes`);
  }

  console.log(
    `VERIFY_DIST_PASS root=${rootDirectory} files=${applicationFiles.length} fonts=${fontFiles.length} `
    + `js_gzip=${jsGzipBytes}B(${(jsGzipBytes / 1024).toFixed(2)}KiB) `
    + `css_gzip=${cssGzipBytes}B(${(cssGzipBytes / 1024).toFixed(2)}KiB) `
    + `ga4=${measurementId}`,
  );
};

/* The StudioZIO Early Access sign-up sits under every download box. It is the
   only form the page may carry, it must post natively to Buttondown (the embed
   endpoint rejects fetch), and the CSP's form-action must admit exactly that
   host and nothing wider. Consent is opt-in: a required, unticked box with the
   versioned wording, and the privacy policy one click away. The download link
   is never inside a form, so the installer is never gated by it. */
const EARLY_ACCESS_ENDPOINT = 'https://buttondown.com/api/emails/embed-subscribe/studiozio';
const EARLY_ACCESS_CONSENT_VERSION = '2026-09-21';
const EARLY_ACCESS_SOURCE = 'www.tempodelay.tech/';
const EARLY_ACCESS_CONSENT_TEXT =
  'I want to receive StudioZIO Early Access emails about product updates, release news and testing opportunities. I can unsubscribe at any time.';
const EARLY_ACCESS_FORM_COUNT = 1;

const verifyEarlyAccessForms = async (indexHtml) => {
  const contract = 'EARLY_ACCESS_FORM';
  const forms = [...indexHtml.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form\s*>/gi)]
    .map((match) => ({ attributes: parseAttributes(match[1]), body: match[2] }));
  if (forms.length !== countMatches(indexHtml, /<form\b/gi)) {
    fail(contract, 'found an unparseable or unterminated form element');
  }
  if (forms.length !== EARLY_ACCESS_FORM_COUNT) {
    fail(contract, `expected ${EARLY_ACCESS_FORM_COUNT} Early Access forms, under the download box; found ${forms.length}`);
  }

  const ids = [...indexHtml.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
  const duplicateId = ids.find((id, index) => ids.indexOf(id) !== index);
  if (duplicateId) fail(contract, `duplicate id ${duplicateId}; each sign-up copy needs its own ids`);

  for (const { attributes, body } of forms) {
    if (attributes.get('action') !== EARLY_ACCESS_ENDPOINT) {
      fail(contract, `a form posts to ${attributes.get('action') ?? '(nowhere)'}, not ${EARLY_ACCESS_ENDPOINT}`);
    }
    if ((attributes.get('method') ?? '').toLowerCase() !== 'post') {
      fail(contract, 'the Early Access form must be a native POST; Buttondown\'s embed endpoint requires one');
    }
    if (!(attributes.get('class') ?? '').split(/\s+/).includes('early-access-form')) {
      fail(contract, 'the form is not the Early Access sign-up');
    }
    const inputs = [...body.matchAll(/<input\b([^>]*)>/gi)].map((match) => parseAttributes(match[1]));
    const hidden = (name) => inputs.find((a) => a.get('type') === 'hidden' && a.get('name') === name)?.get('value');
    if (hidden('metadata__consent_version') !== EARLY_ACCESS_CONSENT_VERSION) {
      fail(contract, `metadata__consent_version must be ${EARLY_ACCESS_CONSENT_VERSION}`);
    }
    if (hidden('metadata__source') !== EARLY_ACCESS_SOURCE) {
      fail(contract, `metadata__source must be ${EARLY_ACCESS_SOURCE}`);
    }
    const email = inputs.find((a) => a.get('name') === 'email');
    if (!email || email.get('type') !== 'email' || !email.has('required')) {
      fail(contract, 'the email field must be a required type="email" input named email');
    }
    const consent = inputs.find((a) => a.get('name') === 'metadata__consent');
    if (!consent || consent.get('type') !== 'checkbox' || !consent.has('required')) {
      fail(contract, 'the consent box must be a required checkbox named metadata__consent');
    }
    if (consent.has('checked')) fail(contract, 'the consent box must start unticked');
    if (!body.includes(EARLY_ACCESS_CONSENT_TEXT)) {
      fail(contract, 'the consent wording differs from the versioned text; change the text, change the version');
    }
    if (!body.includes('href="https://www.studiozio.tech/privacy/"')) {
      fail(contract, 'the sign-up must link the privacy policy');
    }
    if (!/<p\b[^>]*class="form-status"[^>]*role="status"/.test(body)) {
      fail(contract, 'the sign-up must carry a status element');
    }
    if (/\.pkg\b|download_click/.test(body)) {
      fail(contract, 'the download must never sit inside the sign-up form');
    }
  }

  const manifest = JSON.parse(await readFile(path.join(process.cwd(), 'vercel.json'), 'utf8'));
  const block = (manifest.headers ?? []).find((entry) => entry.source === '/(.*)');
  const policy = block?.headers?.find((h) => h.key.toLowerCase() === 'content-security-policy')?.value ?? '';
  const formAction = policy.split(';').map((d) => d.trim()).find((d) => d.startsWith('form-action'));
  if (formAction !== 'form-action https://buttondown.com') {
    fail(contract, `the CSP must say form-action https://buttondown.com exactly; found ${formAction ?? '(none)'}`);
  }
};

/* The Content-Security-Policy allows exactly one inline script, by hash. If the
   gtag bootstrap is edited by so much as a space, the hash stops matching and
   the browser silently refuses to run it: analytics would go quiet in
   production while every local check still passed, which is precisely the
   failure mode style-src already caused once on the sibling sites. So the
   policy and the page are compared here, in the same command that gates the
   production build. */
const verifyPolicyPinsInitializer = async (initializer) => {
  const manifestPath = path.join(process.cwd(), 'vercel.json');
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    fail('CSP_SCRIPT_PIN', `vercel.json must be readable JSON: ${error.message}`);
  }

  const block = (manifest.headers ?? []).find((entry) => entry.source === '/(.*)');
  const policy = block?.headers?.find((h) => h.key.toLowerCase() === 'content-security-policy')?.value;
  if (!policy) {
    fail('CSP_SCRIPT_PIN', 'vercel.json sets no Content-Security-Policy for /(.*)');
  }

  const scriptSrc = policy.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src'));
  if (!scriptSrc) fail('CSP_SCRIPT_PIN', 'the policy declares no script-src');
  if (scriptSrc.includes("'unsafe-inline'")) {
    fail('CSP_SCRIPT_PIN', "script-src must pin the initializer by hash, not admit every inline script with 'unsafe-inline'");
  }

  const pinned = [...scriptSrc.matchAll(/'sha256-([A-Za-z0-9+/=]+)'/g)].map((m) => m[1]);
  const actual = createHash('sha256').update(initializer, 'utf8').digest('base64');
  if (!pinned.includes(actual)) {
    fail(
      'CSP_SCRIPT_PIN',
      `script-src does not pin the inline GA4 initializer this build produced. `
      + `Update the hash in vercel.json and scripts/assemble_vercel_output.mjs to 'sha256-${actual}'`,
    );
  }
};

const requestedDirectory = process.argv[2] ?? 'dist';

verifyOutput(requestedDirectory).catch((error) => {
  console.error(`VERIFY_DIST_FAIL ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
