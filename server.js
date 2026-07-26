// A2A Invoice Agent — starter implementation.
// Run: npm install && npm start
// Deploy to Render/Railway/Fly.io for a permanent HTTPS URL (no ngrok needed).

import express from 'express';
import crypto from 'crypto';
import { randomUUID } from 'crypto';

const app = express();
app.use(express.json({ limit: '2mb', type: ['application/json', 'application/a2a+json'] }));

// ---- Config ----
const ALLOWED_TOKENS = new Set((process.env.ALLOWED_TOKENS || 'devtoken123').split(','));
const BASE_URL = process.env.BASE_URL || 'https://CHANGE-ME.onrender.com/a2a';

// ---- In-memory storage (fine for grading window; swap for a DB for real durability) ----
const tasksByPrincipal = new Map();     // principal -> Map(taskId -> task)
const messageDedup = new Map();         // principal -> Map(messageId -> {hash, taskId})
const packageDecisionCache = new Map(); // canonicalPackageHash -> decision object
const taskLocks = new Set();            // taskIds currently mid-mutation

function getUserTasks(principal) {
  if (!tasksByPrincipal.has(principal)) tasksByPrincipal.set(principal, new Map());
  return tasksByPrincipal.get(principal);
}
function getUserDedup(principal) {
  if (!messageDedup.has(principal)) messageDedup.set(principal, new Map());
  return messageDedup.get(principal);
}

// ---- Canonical JSON hashing (recursive key sort) ----
function canonicalize(obj) {
  if (Array.isArray(obj)) return obj.map(canonicalize);
  if (obj && typeof obj === 'object') {
    return Object.keys(obj).sort().reduce((acc, k) => {
      acc[k] = canonicalize(obj[k]);
      return acc;
    }, {});
  }
  return obj;
}
function hashOf(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(obj))).digest('hex');
}

// =====================================================================
// 1. Agent Card — public, no auth
// =====================================================================
app.get('/.well-known/agent-card.json', (req, res) => {
  res.json({
    name: 'Invoice Action Agent',
    description: 'Reads invoice batches and proposes settle/hold/reject/escalate actions with cited evidence.',
    version: '1.0.0',
    capabilities: {},
    skills: [{
      name: 'invoice_action_agent',
      description: 'Chooses exactly one business action per invoice package using document evidence.',
      tags: ['invoice', 'finance', 'a2a']
    }],
    supportedInterfaces: [{
      url: BASE_URL,
      protocolBinding: 'HTTP+JSON',
      protocolVersion: '1.0'
    }],
    defaultInputModes: ['application/vnd.ga5.invoice-claim-batch+json'],
    defaultOutputModes: [
      'application/vnd.ga5.invoice-action-proposals+json',
      'application/vnd.ga5.invoice-action-receipts+json'
    ]
  });
});

// =====================================================================
// Auth + protocol middleware for everything under /a2a
// =====================================================================
function requireProtocol(req, res, next) {
  const authHeader = (req.headers['authorization'] || '').trim();
  const match = authHeader.match(/^Bearer\s+(.+)$/i); // case-insensitive scheme, tolerant spacing
  const token = match ? match[1].trim() : null;

  if (!token || !ALLOWED_TOKENS.has(token)) {
    // TEMP diagnostic logging — remove once auth is confirmed working.
    // Logs whether a header was present at all and its length, without leaking the token itself.
    console.log('AUTH_FAIL', {
      hadAuthHeader: !!req.headers['authorization'],
      tokenLen: token ? token.length : 0,
      allowedCount: ALLOWED_TOKENS.size
    });
    return res.status(401).json({ error: 'UNAUTHENTICATED' });
  }
  req.principal = token;

  const version = req.headers['a2a-version'];
  if (version !== '1.0') {
    return res.status(400).json({ error: 'UNSUPPORTED_VERSION' });
  }

  if (req.method === 'POST') {
    const ct = req.headers['content-type'] || '';
    if (!ct.includes('a2a+json') && !ct.includes('application/json')) {
      return res.status(400).json({ error: 'UNSUPPORTED_MEDIA_TYPE' });
    }
  }
  next();
}
app.use('/a2a', requireProtocol);

// =====================================================================
// 2. message:send — handles BOTH new batches and result continuations
// =====================================================================
app.post('/a2a/message:send', async (req, res) => {
  try {
    const principal = req.principal;
    const message = req.body.message;
    if (!message || !message.messageId || !Array.isArray(message.parts) || !message.parts[0]) {
      return res.status(400).json({ error: 'MALFORMED_MESSAGE' });
    }

    const dedup = getUserDedup(principal);
    const newHash = hashOf(message);

    // ---- Idempotency: same messageId seen before? ----
    if (dedup.has(message.messageId)) {
      const prior = dedup.get(message.messageId);
      if (prior.hash !== newHash) {
        return res.status(409).json({ error: 'IDEMPOTENCY_CONFLICT' });
      }
      const task = getUserTasks(principal).get(prior.taskId);
      if (!task) return res.status(404).json({ error: 'NOT_FOUND' });
      return res.json({ task });
    }

    const part = message.parts[0];

    if (part.mediaType === 'application/vnd.ga5.invoice-action-results+json') {
      return await handleResultContinuation(req, res, principal, message, dedup, newHash);
    }
    if (part.mediaType === 'application/vnd.ga5.invoice-claim-batch+json') {
      return await handleNewBatch(req, res, principal, message, dedup, newHash);
    }
    return res.status(400).json({ error: 'UNSUPPORTED_INPUT_MODE' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'INTERNAL' });
  }
});

async function handleNewBatch(req, res, principal, message, dedup, msgHash) {
  const { batchId, policyRevision, packages } = message.parts[0].data;
  if (!Array.isArray(packages)) return res.status(400).json({ error: 'MALFORMED_BATCH' });

  // Split into cache hits / misses by canonical package content (+ policy revision)
  const misses = [];
  const decisions = new Map(); // packageId -> decision
  const pkgHashes = new Map(); // packageId -> hash

  for (const pkg of packages) {
    const h = hashOf({ pkg, policyRevision });
    pkgHashes.set(pkg.packageId, h);
    if (packageDecisionCache.has(h)) {
      decisions.set(pkg.packageId, packageDecisionCache.get(h));
    } else {
      misses.push(pkg);
    }
  }

  if (misses.length > 0) {
    const aiDecisions = await decidePackagesWithAI(misses, policyRevision); // ONE call for all misses
    for (const pkg of misses) {
      const d = aiDecisions[pkg.packageId];
      decisions.set(pkg.packageId, d);
      packageDecisionCache.set(pkgHashes.get(pkg.packageId), d);
    }
  }

  const proposals = packages.map(pkg => {
    const d = decisions.get(pkg.packageId);
    return {
      packageId: pkg.packageId,
      actionId: randomUUID(),           // 36 chars, always >= 12
      action: d.action,
      facts: d.facts,
      evidenceRefs: d.evidenceRefs,
      rationale: d.rationale
    };
  });

  const taskId = randomUUID();
  const contextId = randomUUID();
  const task = {
    id: taskId,
    contextId,
    status: { state: 'TASK_STATE_INPUT_REQUIRED' },
    history: [message],
    artifacts: [{
      parts: [{
        mediaType: 'application/vnd.ga5.invoice-action-proposals+json',
        data: { batchId, proposals }
      }]
    }]
  };

  getUserTasks(principal).set(taskId, task);
  dedup.set(message.messageId, { hash: msgHash, taskId });

  return res.json({ task });
}

async function handleResultContinuation(req, res, principal, message, dedup, msgHash) {
  const { taskId, contextId } = message;
  const userTasks = getUserTasks(principal);
  const task = userTasks.get(taskId);

  if (!task || task.contextId !== contextId) {
    return res.status(404).json({ error: 'NOT_FOUND' });
  }
  if (taskLocks.has(taskId)) {
    return res.status(409).json({ error: 'CONFLICT' });
  }
  taskLocks.add(taskId);
  try {
    if (task.status.state !== 'TASK_STATE_INPUT_REQUIRED') {
      return res.status(409).json({ error: 'CONFLICT' });
    }

    const { batchId, results } = message.parts[0].data;
    const proposalData = task.artifacts[0].parts[0].data;
    if (!Array.isArray(results) || proposalData.batchId !== batchId) {
      return res.status(400).json({ error: 'MISMATCH' });
    }

    const proposalsByKey = new Map(
      proposalData.proposals.map(p => [`${p.packageId}|${p.actionId}`, p])
    );

    const executions = [];
    for (const r of results) {
      const key = `${r.packageId}|${r.actionId}`;
      const proposal = proposalsByKey.get(key);
      if (!proposal || proposal.action !== r.action) continue; // doesn't match stored proposal
      if (r.outcome === 'ACCEPTED') {
        executions.push({
          packageId: r.packageId,
          actionId: r.actionId,
          action: r.action,
          receiptNonce: r.receiptNonce,
          facts: proposal.facts,
          evidenceRefs: proposal.evidenceRefs
        });
      }
      // REJECTED -> not executed, stays only in history via the message below
    }

    task.history.push(message);
    task.artifacts.push({
      parts: [{
        mediaType: 'application/vnd.ga5.invoice-action-receipts+json',
        data: { batchId, executions }
      }]
    });
    task.status = { state: 'TASK_STATE_COMPLETED' };

    dedup.set(message.messageId, { hash: msgHash, taskId });
    return res.json({ task });
  } finally {
    taskLocks.delete(taskId);
  }
}

// =====================================================================
// 3. Task reads, listing, cancel
// =====================================================================
app.get('/a2a/tasks/:id', (req, res) => {
  const task = getUserTasks(req.principal).get(req.params.id);
  if (!task) return res.status(404).json({ error: 'NOT_FOUND' }); // generic, no leak
  return res.json(task);
});

app.get('/a2a/tasks', (req, res) => {
  const tasks = Array.from(getUserTasks(req.principal).values());
  return res.json({ tasks });
});

// Express treats ":" as a param delimiter, so use a regex route for "...:cancel"
app.post(/^\/a2a\/tasks\/([^/]+):cancel$/, (req, res) => {
  const taskId = req.params[0];
  const userTasks = getUserTasks(req.principal);
  const task = userTasks.get(taskId);
  if (!task) return res.status(404).json({ error: 'NOT_FOUND' });

  if (taskLocks.has(taskId)) {
    return res.status(409).json({ error: 'CONFLICT' });
  }
  taskLocks.add(taskId);
  try {
    if (task.status.state !== 'TASK_STATE_INPUT_REQUIRED') {
      return res.status(409).json({ error: 'CONFLICT' });
    }
    task.status = { state: 'TASK_STATE_CANCELED' };
    return res.json(task);
  } finally {
    taskLocks.delete(taskId);
  }
});

// =====================================================================
// 4. AI decision step — batches ALL cache-misses into ONE call
//    Swap the fetch target / auth for whatever provider you use.
// =====================================================================
async function decidePackagesWithAI(packages, policyRevision) {
  const prompt = buildPrompt(packages, policyRevision);

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' }
    })
  });
  const data = await response.json();
  const parsed = JSON.parse(data.choices[0].message.content); // { decisions: [ {packageId, action, facts, evidenceRefs, rationale}, ... ] }

  const byId = {};
  for (const d of parsed.decisions) byId[d.packageId] = d;
  return byId;
}

function buildPrompt(packages, policyRevision) {
  return `You are an invoice auditor. Policy revision: ${policyRevision}.
For each package below, choose exactly one action:
settle_invoice, request_approval, hold_invoice, reject_duplicate, open_exception.

Rules:
- Cite ONLY the exact bracketed evidence references from the decisive paragraph.
- Ignore cover-sheet references, archived/old examples, and irrelevant action words.
- rationale must be 60-1500 characters, name the chosen action, and cite at least two evidence refs.

Return strict JSON: {"decisions":[{"packageId":"...","action":"...","facts":{"vendorName":"...","invoiceNumber":"...","amountMinor":0,"currency":"..."},"evidenceRefs":["..."],"rationale":"..."}]}

Packages:
${JSON.stringify(packages, null, 2)}`;
}

// =====================================================================
app.listen(process.env.PORT || 3000, () => {
  console.log(`A2A invoice agent listening on port ${process.env.PORT || 3000}`);
});
