import fs from "fs";
import path from "path";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { v4 as uuidv4 } from "uuid";
import { GoogleGenAI } from "@google/genai";

dotenv.config();

// ---------- ENV ----------
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
if (!GOOGLE_API_KEY) {
  throw new Error("GOOGLE_API_KEY is not set");
}

const client = new GoogleGenAI({ apiKey: GOOGLE_API_KEY });
const GEMINI_MODEL = "gemini-2.5-flash";

// ---------- APP ----------
const app = express();
app.use(cors());
app.use(express.json());

// ---------- LOAD SURVEY (safe path) ----------
const SURVEY_PATH = path.join(
  process.cwd(),
  "Doctor_View-Veselibas_novertejuma_anketa_eng.json",
);
const SURVEY = JSON.parse(fs.readFileSync(SURVEY_PATH, "utf-8"));

// ---------- STATE (serverless: not persistent гарантовано) ----------
const SESSIONS = {};

// ---------- HELPERS ----------
function log(msg) {
  console.log(`[LOG] ${msg}`);
}

async function humanize(text) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = await client.models.generateContent({
        model: GEMINI_MODEL,
        contents:
          "Rewrite the following text to sound natural and spoken, " +
          "as if said by a human. " +
          "Do not add new information. Do not answer the question.\n\n" +
          `Text:\n${text}`,
      });
      return (result.text ?? "").trim();
    } catch (e) {
      log(`HUMANIZE ERROR ${attempt + 1}/3: ${e}`);
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  return text;
}

function extractJSON(text) {
  if (!text) return null;
  let t = text.trim();
  if (t.startsWith("```")) {
    t = t
      .replace(/```json/g, "")
      .replace(/```/g, "")
      .trim();
  }
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

// ---------- READY CLASSIFIER ----------
async function classifyReady(userText) {
  const prompt = `
User answer:
"${userText}"

Question:
"Are you ready to begin?"

Return ONLY valid JSON:
{ "ready": true | false | null }
`;
  for (let i = 0; i < 3; i++) {
    try {
      const result = await client.models.generateContent({
        model: GEMINI_MODEL,
        contents: prompt,
      });
      const data = extractJSON(result.text);
      if (data && "ready" in data) return data.ready;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return null;
}

// ---------- SURVEY CLASSIFIER ----------
async function classifyAnswer(question, userText) {
  const prompt = `
You are a medical form answer classifier.

Question:
${question.label}

Response type:
${question.response_type}

Options:
${JSON.stringify(question.response_options || [], null, 2)}

User answer:
"${userText}"

Return ONLY valid JSON.

single_select:
{ "selected_option_id": number | null }

multi_select:
{ "selected_option_ids": number[] }

integer:
{ "value": number | null }
`;

  for (let i = 0; i < 3; i++) {
    try {
      // ✅ FIX: тут був "model.generateContent" (model не існує)
      const result = await client.models.generateContent({
        model: GEMINI_MODEL,
        contents: prompt,
      });
      return extractJSON(result.text);
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return null;
}

function isValidAnswer(question, aiResult) {
  if (!aiResult) return false;
  const rt = question.response_type;
  if (rt === "single_select") return aiResult.selected_option_id != null;
  if (rt === "multi_select") return Array.isArray(aiResult.selected_option_ids);
  if (rt === "integer") return aiResult.value != null;
  return false;
}

function getQuestion(s) {
  if (s.section >= SURVEY.sections.length) return null;
  const section = SURVEY.sections[s.section];
  if (s.question >= section.items.length) return null;
  return section.items[s.question];
}

function nextQuestion(s) {
  s.chunk = 0;
  s.question += 1;
  if (s.question >= SURVEY.sections[s.section].items.length) {
    s.question = 0;
    s.section += 1;
  }
}

// ---------- ENDPOINTS ----------
app.post("/start", async (req, res) => {
  const sid = uuidv4();

  SESSIONS[sid] = {
    state: "WAIT_START",
    section: 0,
    question: 0,
    chunk: 0,
    answers: {},
  };

  const greeting =
    "Hello! I am Līga, your virtual assistant. " +
    "We will go through a short survey. " +
    "Are you ready to begin?";

  res.json({
    session_id: sid,
    say: await humanize(greeting),
  });
});

app.post("/answer", async (req, res) => {
  const { session_id, text } = req.body || {};
  if (!session_id || typeof text !== "string") {
    return res.status(400).json({ detail: "Missing session_id or text" });
  }

  if (!SESSIONS[session_id]) {
    return res.status(404).json({ detail: "Session not found" });
  }

  const s = SESSIONS[session_id];
  const userText = text.trim();
  log(`USER SAID: ${userText}`);

  // WAIT FOR READY
  if (s.state === "WAIT_START") {
    const ready = await classifyReady(userText);
    if (ready === true) {
      s.state = "SURVEY";
      const q = getQuestion(s);
      return res.json({ say: await humanize(q.label) });
    }
    return res.json({
      say: await humanize(
        "No problem. Just let me know when you are ready to begin.",
      ),
    });
  }

  // SURVEY
  const q = getQuestion(s);
  if (!q) {
    // ❗ На Vercel fs.writeFileSync небажано. Краще просто повернути результат.
    return res.json({
      say: await humanize("Thank you. The survey is complete."),
      result: s.answers,
    });
  }

  const aiResult = await classifyAnswer(q, userText);

  if (!isValidAnswer(q, aiResult)) {
    return res.json({
      say: await humanize(`I didn’t quite understand. ${q.label}`),
    });
  }

  const qid = String(q.id);
  if (!s.answers[qid]) s.answers[qid] = [];
  s.answers[qid].push(aiResult);

  if (q.response_type === "multi_select") {
    const opts = q.response_options.slice(s.chunk, s.chunk + 4);
    s.chunk += 4;
    if (opts.length > 0) {
      const labels = opts.map((o) => o.label).join(", ");
      return res.json({
        say: await humanize(`Do any of these apply: ${labels}`),
      });
    }
  }

  nextQuestion(s);

  const nq = getQuestion(s);
  if (!nq) {
    return res.json({
      say: await humanize("Thank you. The survey is complete."),
      result: s.answers,
    });
  }

  res.json({ say: await humanize(nq.label) });
});

// ✅ Vercel needs default export (no listen)
export default app;
