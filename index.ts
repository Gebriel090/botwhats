import "dotenv/config";
import pkg from "whatsapp-web.js";
const { Client, LocalAuth } = pkg;
import qrcode from "qrcode-terminal";
import { handleIncomingMessage } from "./botLogic";

const client = new Client({
  authStrategy: new LocalAuth(),
  puppeteer: {
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
    handleSIGINT: false,
  },
});

client.on("qr", (qr: string) => {
  console.log("📸 QR Code do QG Gerado:");
  qrcode.generate(qr, { small: true });
});

client.on("ready", () => console.log("🎖️ GENERAL ONLINE NO FRONT."));

client.on("message", async (msg: any) => {
  // 1. FILTRAGEM MAIS RIGOROSA
  // Ignora status, grupos, mensagens oficiais do WhatsApp e mensagens enviadas pelo próprio bot (importante!)
  if (
    msg.from.includes("status") ||
    msg.from.includes("@g.us") ||
    msg.from.includes("broadcast") ||
    msg.type === "e2e_notification" ||
    msg.type === "notification_template" ||
    msg.fromMe // Ignora mensagens enviadas pelo próprio número (evita loop)
  ) {
    return;
  }

  try {
    let userIdentifier = msg.from;

    // 2. TRATAMENTO DE LID (CORRIGIDO)
    if (msg.from.includes("@lid")) {
      try {
        const contact = await msg.getContact();
        if (contact && contact.number) {
          userIdentifier = contact.number + "@c.us";
        } else {
          // Se não conseguiu pegar o número, não adianta continuar.
          // O ID bruto não serve para o seu banco de dados.
          return;
        }
      } catch (contactError) {
        // Se der erro aqui, ignora a mensagem silenciosamente para não travar o bot
        // console.warn("⚠️ Ignorando mensagem de LID não resolvido.");
        return;
      }
    }

    const chat = await msg.getChat();

    // Evita crash se não conseguir enviar o "digitando..."
    chat.sendStateTyping().catch(() => {});

    let mediaData = undefined;
    if (msg.hasMedia) {
      try {
        const media = await msg.downloadMedia();
        if (media) {
          mediaData = {
            mimetype: media.mimetype,
            data: media.data,
            isImage: media.mimetype.includes("image"),
          };
        }
      } catch (mediaError) {
        console.error("❌ Falha ao processar arquivo:", mediaError);
        // Se a mídia falhou, avisa o usuário ou retorna para não processar vazio
        return;
      }
    }

    const response = await handleIncomingMessage(
      userIdentifier,
      msg.body || "",
      mediaData
    );

    // Verifica se há resposta antes de tentar enviar
    if (response && response.message) {
      // Usa userIdentifier garantido (número@c.us) em vez de msg.from (que pode ser LID)
      await client.sendMessage(userIdentifier, response.message);
    }

    chat.clearState().catch(() => {});
  } catch (error) {
    console.error("❌ ERRO NO SISTEMA:", error);
  }
});

client.initialize();
