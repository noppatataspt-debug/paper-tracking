// /api/parse-coa-muda.js
// Vercel Serverless Function — receives PDF, returns parsed COA data
// 
// Setup:
//   - ใส่ ANTHROPIC_API_KEY ใน Vercel Env Vars
//   - Deploy ไฟล์นี้ใน /api/ folder ของ project
// 
// Usage:
//   POST /api/parse-coa-muda
//   Body: { pdf_base64: "..." }
//   Returns: { ok: true, parsed: {...} } or { ok: false, error: "..." }

export const config = {
  runtime: 'edge',
  // Edge function: ต้องเริ่มตอบภายใน ~25 วินาที — การอ่าน COA 1 หน้าปกติใช้ไม่ถึง 10 วินาที
};

const SYSTEM_PROMPT = `คุณคือ AI ที่ช่วยอ่าน Certificate of Analysis (COA) จาก Muda Paper Mills SDN BHD

อ่าน PDF แล้วคืน JSON เท่านั้น (ไม่มีคำอธิบาย ไม่มี markdown fence):

{
  "invoice_no": "26040880",
  "delivery_date": "2026-04-29",
  "picking_list": "F26/03500",
  "product": "CORE BOARD - (A)",
  "substance_spec_gsm": 350,
  "test_results": {
    "substance":  [346, 356],
    "thickness":  [0.53, 0.55],
    "moisture":   [6.4, 7.2],
    "bursting":   [4.0, 4.3],
    "bonding":    [211, 240],
    "cobb":       [163, 284]
  }
}

กฎสำคัญ:
- ค่า range "346 ~ 356" หรือ "346~356" → [346, 356]
- ค่าเดียว "5.0" → [5.0, 5.0]
- ถ้าฟิลด์ไหนไม่มีใน COA → null (ทั้งฟิลด์)
- units ตามต้นฉบับ ไม่ต้องแปลง (เช่น bursting เป็น kg/cm² ก็คงไว้)
- delivery_date format: YYYY-MM-DD เสมอ
- ห้ามเดา — ถ้าอ่านไม่ออก/ไม่ชัด → null

field mapping:
- "SUBSTANCE (gsm)" ใน Test Results → substance
- "THICKNESS (mm)" → thickness  
- "MOISTURE (%)" → moisture
- "BURSTING (kg/cm²)" → bursting
- "BONDING (J/M²)" → bonding
- "COBB (gsm)" → cobb`;

export default async function handler(req) {
  // CORS headers (รับ request จาก paper-in.html)
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResp({ ok: false, error: 'Method not allowed — POST only' }, 405, corsHeaders);
  }

  // Check API key configured
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return jsonResp({ ok: false, error: 'Server config error: ANTHROPIC_API_KEY not set' }, 500, corsHeaders);
  }

  // Parse body
  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResp({ ok: false, error: 'Invalid JSON body' }, 400, corsHeaders);
  }

  const { pdf_base64 } = body;
  if (!pdf_base64 || typeof pdf_base64 !== 'string') {
    return jsonResp({ ok: false, error: 'pdf_base64 (string) required in body' }, 400, corsHeaders);
  }

  // Sanity check: PDF base64 ปกติใหญ่ < 5MB
  // (1MB base64 = ~750KB original; 5MB base64 = ~3.75MB original)
  const sizeMB = pdf_base64.length / (1024 * 1024);
  if (sizeMB > 5) {
    return jsonResp({ ok: false, error: `PDF too large (${sizeMB.toFixed(1)}MB base64) — max 5MB` }, 400, corsHeaders);
  }

  // Call Claude API (max_tokens เผื่อไว้ 4096 — รุ่นใหม่นับ token มากขึ้น และอาจมีส่วน "คิด" รวมอยู่ด้วย)
  const result = await callClaude(apiKey, SYSTEM_PROMPT, [
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf_base64 } },
    { type: 'text', text: 'อ่าน COA นี้และคืน JSON ตาม schema' }
  ], 4096);

  if (!result.ok) {
    return jsonResp({ ok: false, error: result.error, detail: result.detail, model: result.model }, result.status, corsHeaders);
  }

  const out = extractJson(result.data);
  if (!out.ok) {
    return jsonResp({ ok: false, error: out.error, raw_response: out.raw_response, model: result.model }, 502, corsHeaders);
  }

  // Return parsed data + usage info (for cost monitoring)
  return jsonResp({
    ok: true,
    model: result.model,
    parsed: out.parsed,
    usage: usageInfo(result.data)
  }, 200, corsHeaders);
}

// ============================================================
// ส่วนเรียก Claude API (โค้ดชุดเดียวกันใน parse-coa-muda.js และ parse-coa-material.js)
// ============================================================
// รุ่น AI ที่ใช้อ่าน COA
// - claude-sonnet-4-5 ถูกยกเลิกเมื่อ 30 พ.ย. 2026 (เรียกแล้วได้ 404) · claude-sonnet-4-6 จะถูกยกเลิกไม่เร็วกว่า 17 ก.พ. 2027
// - ถ้ารุ่นนี้ถูกยกเลิกอีก: ตั้ง ANTHROPIC_MODEL ใน Vercel Env Vars แล้ว Redeploy ได้เลย ไม่ต้องแก้โค้ด
//   (รุ่นปัจจุบัน/วันยกเลิก: https://platform.claude.com/docs/en/about-claude/model-deprecations)
const DEFAULT_MODEL = 'claude-sonnet-5-5';

function getModel() {
  return (process.env.ANTHROPIC_MODEL || '').trim() || DEFAULT_MODEL;
}

// รุ่น 4.x และเก่ากว่า ไม่รู้จัก thinking แบบ between_tools / output_config.effort → ไม่ส่งไป
function isLegacyModel(model) {
  return /^claude-(3|sonnet-4|opus-4|haiku-4)/.test(model);
}

// ตั้งแต่ Sonnet 5.5: ถ้าไม่ระบุ thinking ระบบจะ "คิดก่อนตอบ" เองโดยอัตโนมัติ และ token ที่ใช้คิดนับรวมใน max_tokens
// งานอ่านค่าจาก COA ไม่ต้องคิดยาว → ปิดการคิดล่วงหน้า (between_tools) + effort ปานกลาง ให้ตอบเร็วและไม่เปลือง
function buildClaudeBody(model, system, content, maxTokens, lean) {
  const body = { model, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] };
  if (!lean && !isLegacyModel(model)) {
    body.thinking = { type: 'between_tools' };
    body.output_config = { effort: 'medium' };
  }
  return body;
}

// เรียก API — ถ้าโดนปฏิเสธ (400) เพราะพารามิเตอร์ thinking/effort ไม่รองรับในรุ่นที่ตั้งไว้ → ลองใหม่ 1 ครั้งแบบไม่ส่งสองค่านี้
// คืน { ok:true, data, model } หรือ { ok:false, status, error, detail, model }
async function callClaude(apiKey, system, content, maxTokens) {
  const model = getModel();
  let lean = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    let resp;
    try {
      resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(buildClaudeBody(model, system, content, maxTokens, lean)),
      });
    } catch (err) {
      return { ok: false, status: 502, model, error: `Network error calling Claude API: ${err.message}` };
    }

    if (resp.ok) {
      let data;
      try { data = await resp.json(); }
      catch { return { ok: false, status: 502, model, error: 'Claude API returned invalid JSON' }; }
      return { ok: true, data, model };
    }

    const errText = await resp.text().catch(() => '');
    if (resp.status === 400 && !lean && /thinking|output_config|effort|between_tools/i.test(errText)) {
      lean = true;      // รุ่นนี้ไม่รับพารามิเตอร์ชุดใหม่ → ลองอีกครั้งแบบพื้นฐาน
      continue;
    }

    // แปลรหัส error ที่พบบ่อยให้อ่านแล้วรู้สาเหตุทันที (ข้อความนี้ขึ้นบนหน้าเว็บ)
    let hint = '';
    if (resp.status === 404) hint = ` — ไม่พบรุ่น AI "${model}" (น่าจะถูกยกเลิกแล้ว) ให้ตั้ง ANTHROPIC_MODEL เป็นรุ่นปัจจุบันใน Vercel แล้ว Redeploy`;
    else if (resp.status === 401 || resp.status === 403) hint = ' — ANTHROPIC_API_KEY ไม่ถูกต้อง ถูกยกเลิก หรือไม่มีสิทธิ์ใช้รุ่นนี้';
    else if (resp.status === 429) hint = ' — เรียกถี่เกินไปหรือเกินโควตา/เครดิตหมด ลองใหม่อีกครั้งภายหลัง';
    else if (resp.status >= 500) hint = ' — ระบบ AI ขัดข้องชั่วคราว ลองใหม่อีกครั้ง';
    return { ok: false, status: 502, model, error: `Claude API error (${resp.status})${hint}`, detail: errText.slice(0, 500) };
  }
  return { ok: false, status: 502, model, error: 'Claude API error (400) — พารามิเตอร์ไม่ถูกต้อง' };
}

// ดึง JSON จากคำตอบ — คำตอบอาจมี block ประเภท thinking นำหน้า จึงเลือกตาม type ไม่ใช่ตำแหน่ง
// คืน { ok:true, parsed } หรือ { ok:false, error, raw_response }
function extractJson(data) {
  if (data.stop_reason === 'refusal') {
    return { ok: false, error: 'AI ปฏิเสธที่จะอ่านเอกสารนี้ (refusal) — ลองใหม่ หรือกรอกค่า COA ด้วยมือ' };
  }
  const texts = (data.content || []).filter(b => b.type === 'text' && b.text);
  if (!texts.length) {
    return {
      ok: false,
      error: data.stop_reason === 'max_tokens'
        ? 'AI ตอบไม่จบ (ใช้ token ครบ max_tokens ก่อนเขียนคำตอบ) — ลองใหม่อีกครั้ง'
        : 'No text in Claude response'
    };
  }
  const raw = texts.map(b => b.text).join('\n');
  let clean = raw.replace(/```json\s*|```\s*/g, '').trim();
  // เผื่อมีข้อความนำ/ตามหลัง JSON → ตัดเอาเฉพาะ { ... } ชั้นนอกสุด
  const i = clean.indexOf('{'), j = clean.lastIndexOf('}');
  if (i !== -1 && j > i) clean = clean.slice(i, j + 1);
  try {
    return { ok: true, parsed: JSON.parse(clean) };
  } catch {
    return {
      ok: false,
      error: data.stop_reason === 'max_tokens'
        ? 'AI ตอบไม่จบ (คำตอบถูกตัดที่ max_tokens) — ลองใหม่อีกครั้ง'
        : 'Could not parse Claude response as JSON',
      raw_response: raw.slice(0, 500)
    };
  }
}

// ค่าใช้จ่ายโดยประมาณ (USD) — คิดด้วยอัตรา $3/MTok (input) และ $15/MTok (output) ของ Sonnet รุ่นก่อน
// รุ่นใหม่นับ token มากขึ้นราว 30% และราคาอาจต่างไป → เป็นตัวเลขประมาณเท่านั้น ยอดจริงดูที่ Anthropic Console
function usageInfo(data) {
  const u = data.usage || {};
  return {
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    estimated_cost_usd: ((u.input_tokens || 0) * 3 / 1e6 + (u.output_tokens || 0) * 15 / 1e6).toFixed(4)
  };
}

function jsonResp(data, status, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}
