import { adminDB } from "./lib/firebaseAdmin";
import { GoogleGenerativeAI, Part } from "@google/generative-ai";
import Groq from "groq-sdk";
import fs from "fs";
import path from "path";
import os from "os";

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!);
const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

export interface BotResponse {
  message: string;
}

export async function handleIncomingMessage(
  userPhone: string,
  messageBody: string,
  mediaData?: { mimetype: string; data: string; isImage?: boolean }
): Promise<BotResponse> {
  try {
    const userId = await getUserIdByPhone(userPhone);

    if (!userId) {
      if (messageBody.length > 10 && !messageBody.includes(" ")) {
        const linked = await linkUserToWhatsapp(userPhone, messageBody.trim());
        if (linked)
          return {
            message:
              "🎖️ *COMANDO ATIVADO!* \n\nO General assumiu o controle. O que deseja monitorar agora?",
          };
      }
      return {
        message:
          "🔒 *ACESSO NEGADO.* \n\nEnvie o *Código de Conexão* para autorizar seu dispositivo no QG.",
      };
    }

    // PROCESSAMENTO PARALELO
    const tasks: [
      Promise<string>,
      Promise<any[]>,
      Promise<string | undefined>
    ] = [
      gatherFullFinancialContext(userId),
      getChatHistory(userId),
      mediaData && !mediaData.isImage
        ? transcribeWithGroq(mediaData)
        : Promise.resolve(undefined),
    ];

    const [context, history, transcription] = await Promise.all(tasks);
    let finalMessage = transcription || messageBody.trim();

    if (finalMessage.toLowerCase() === "sair") {
      await unlinkUser(userPhone);
      return { message: "🔌 *DESCONECTADO.* \n\nOperação encerrada, General." };
    }

    // CÉREBRO IA
    const response = await processWithGemini(
      userId,
      finalMessage,
      context,
      history,
      mediaData
    );

    // Salva histórico em background
    saveChatHistory(userId, finalMessage, response.message).catch(() => {});

    return response;
  } catch (error) {
    console.error("Erro BotLogic:", error);
    return {
      message:
        "⚠️ *ERRO NO RADAR.* \n\nTive um problema técnico. Repita a ordem!",
    };
  }
}

async function processWithGemini(
  userId: string,
  text: string,
  context: string,
  history: any[],
  mediaData?: any
): Promise<BotResponse> {
  const systemPrompt = `Você é o "General do Complexo", um comandante financeiro de elite. 
  
  Sua personalidade: Direto, usa termos militares, focado em resultados, organiza dados com emojis e negrito.
  
  DADOS REAIS DO QG (Consulte isso antes de responder):
  ${context}

  ⚠️ REGRAS DE OURO (MALDADE FINANCEIRA):
  1. Qualquer saída de dinheiro (Pix enviado, transferência de origem, pagamento, compra) deve ser classificada como "expense" (DESPESA).
  2. Entradas (Pix recebido, salário, bônus) são "income" (RECEITA).
  3. SEMPRE formate números assim: *R$ 1.000,00*.
  4. Use listas com bullets (• ou 🔹) para organizar informações.

  RESPOSTA JSON OBRIGATÓRIA:
  { 
    "action": "create_transaction" | "talk", 
    "type": "expense" | "income", 
    "value": 0, 
    "description": "txt", 
    "category": "txt", 
    "response": "Sua resposta estratégica ao usuário" 
  }`;

  try {
    const chatSession = model.startChat({
      history: history.map((h) => ({
        role: h.role === "user" ? "user" : "model",
        parts: [{ text: h.content }],
      })),
    });

    const parts: any[] = [{ text: systemPrompt }];
    if (mediaData?.isImage) {
      parts.push({
        inlineData: { mimeType: mediaData.mimetype, data: mediaData.data },
      });
      parts.push({
        text: "Analise esta imagem. Se for um comprovante de Pix enviado, registre como DESPESA (expense). Se for recebido, como RECEITA (income).",
      });
    } else {
      parts.push({ text });
    }

    const result = await chatSession.sendMessage(parts);
    const responseText = result.response.text();

    const cleanText = responseText.replace(/```json|```/g, "").trim();
    const data = JSON.parse(
      cleanText.substring(
        cleanText.indexOf("{"),
        cleanText.lastIndexOf("}") + 1
      )
    );

    if (data.action === "create_transaction") {
      await saveTransaction(userId, data);
      const emoji = data.type === "income" ? "💰" : "💸";
      const tipoTxt = data.type === "income" ? "Receita" : "Despesa";

      return {
        message:
          `📸 *VISÃO DO GENERAL: REGISTRO EFETUADO!*\n\n` +
          `• *Status:* ✅ Sincronizado\n` +
          `• *Tipo:* ${tipoTxt} ${emoji}\n` +
          `• *Valor:* **R$ ${data.value.toFixed(2)}**\n` +
          `• *Item:* ${data.description}\n` +
          `• *Categoria:* 📂 ${data.category}\n\n` +
          `🎖️ _Relatório atualizado no seu painel principal._`,
      };
    }

    // Formatação extra para respostas de chat comum
    let botResponse = data.response || cleanText;
    if (botResponse.length < 5) botResponse = cleanText;

    return { message: botResponse };
  } catch (e) {
    return {
      message:
        "🎖️ *COMANDO INVÁLIDO.* \n\nNão consegui processar os dados do campo de batalha.",
    };
  }
}

// --- DB HELPERS ---
function cleanId(id: string): string {
  return id.replace(/\D/g, "");
}

async function getUserIdByPhone(phone: string) {
  const doc = await adminDB
    .collection("whatsapp_users")
    .doc(cleanId(phone))
    .get();
  return doc.exists ? doc.data()?.userId : null;
}

async function linkUserToWhatsapp(phone: string, inputCode: string) {
  const userDoc = await adminDB.collection("users").doc(inputCode).get();
  if (!userDoc.exists) return false;
  await adminDB
    .collection("whatsapp_users")
    .doc(cleanId(phone))
    .set({
      userId: inputCode,
      phone: cleanId(phone),
      linkedAt: new Date(),
    });
  return true;
}

async function getChatHistory(userId: string) {
  const snap = await adminDB
    .collection("users")
    .doc(userId)
    .collection("chat_history")
    .orderBy("createdAt", "desc")
    .limit(6)
    .get();
  return snap.docs.map((doc) => doc.data()).reverse();
}

async function saveChatHistory(
  userId: string,
  userMsg: string,
  botMsg: string
) {
  const ref = adminDB
    .collection("users")
    .doc(userId)
    .collection("chat_history");
  await ref.add({ role: "user", content: userMsg, createdAt: new Date() });
  await ref.add({ role: "bot", content: botMsg, createdAt: new Date() });
}

async function gatherFullFinancialContext(userId: string): Promise<string> {
  const [trans, debts] = await Promise.all([
    adminDB
      .collection("users")
      .doc(userId)
      .collection("transactions")
      .orderBy("date", "desc")
      .limit(10)
      .get(),
    adminDB
      .collection("users")
      .doc(userId)
      .collection("debts")
      .where("isPaid", "==", false)
      .limit(5)
      .get(),
  ]);

  const transList = trans.docs
    .map((doc) => {
      const d = doc.data();
      const date = d.date?.toDate
        ? d.date.toDate().toLocaleDateString()
        : "N/A";
      return `[${date}] ${d.description}: R$ ${d.value} (${d.type})`;
    })
    .join("\n");

  const debtsList = debts.docs
    .map((doc) => `- ${doc.data().title}: R$ ${doc.data().value}`)
    .join("\n");

  return `### HISTÓRICO DE TRANSAÇÕES (ÚLTIMAS 10):\n${
    transList || "Vazio"
  }\n\n### DÍVIDAS ATIVAS:\n${debtsList || "Nenhuma"}`;
}

async function unlinkUser(phone: string) {
  await adminDB.collection("whatsapp_users").doc(cleanId(phone)).delete();
}

async function saveTransaction(userId: string, data: any) {
  await adminDB
    .collection("users")
    .doc(userId)
    .collection("transactions")
    .add({
      value: Number(data.value),
      type: data.type || "expense",
      description: data.description,
      category: data.category,
      date: new Date(),
      createdAt: new Date(),
      source: "whatsapp",
    });
}

async function transcribeWithGroq(media: any): Promise<string> {
  const temp = path.join(os.tmpdir(), `audio_${Date.now()}.m4a`);
  fs.writeFileSync(temp, Buffer.from(media.data, "base64"));
  try {
    const res = await groq.audio.transcriptions.create({
      file: fs.createReadStream(temp),
      model: "whisper-large-v3",
      language: "pt",
      response_format: "json",
    });
    return res.text;
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}
