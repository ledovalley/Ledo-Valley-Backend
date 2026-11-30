/*
 * Spotting junk enquiries (contact and distributor forms).
 *
 * Bots fill these forms with random strings ("rTqZkLmBn", "xkcdqwpz").
 * Each check gives a reason; an enquiry with a reason is saved in the
 * admin's Spam tab (not deleted, in case it's real) and you get no email.
 *
 * Kept deliberately gentle: real Indian names and town names must pass.
 */

const VOWELS = /[aeiouy]/i;

/* One word that looks typed at random. */
const randomWord = (w) => {
  const word = w.replace(/[^A-Za-z]/g, "");
  if (word.length < 6) return false;

  // Case flipping inside a word: "rTqZkLm" (not "McDonald" / "LedoValley").
  let flips = 0;
  for (let i = 1; i < word.length; i++) {
    const a = word[i - 1], b = word[i];
    if ((a === a.toUpperCase()) !== (b === b.toUpperCase())) flips++;
  }
  if (flips >= 4) return true;

  // Almost no vowels in a long word: "xkcdqwpz".
  const vowels = (word.match(/[aeiouy]/gi) || []).length;
  if (word.length >= 7 && vowels / word.length < 0.15) return true;

  // A long run of consonants: "sdfghjk".
  if (/[^aeiouy]{6,}/i.test(word)) return true;

  return false;
};

/* Does this text look like keyboard mashing? */
export const looksRandom = (text) => {
  const words = String(text || "").split(/\s+/).filter((w) => /[A-Za-z]{6,}/.test(w));
  if (!words.length) return false;
  const bad = words.filter(randomWord).length;
  // One odd word in a long message is fine; most words odd is not.
  return bad >= 1 && bad / words.length >= 0.5;
};

const LINK = /(https?:\/\/|www\.|\.(com|net|ru|xyz|top|info|biz)\b)/i;

/**
 * @returns {string|null} why it looks like spam, or null if it looks fine.
 *   body.website       hidden field: real visitors never fill it
 *   body.elapsedMs     time between opening the form and sending it
 */
export const spamReason = (body = {}) => {
  if (String(body.website || "").trim()) return "Hidden field filled (bot)";

  const elapsed = Number(body.elapsedMs);
  if (!Number.isFinite(elapsed)) return "Not sent from the website form";
  if (elapsed < 3000) return "Sent within 3 seconds of opening the form (bot)";

  const { fullName, companyName, subject, message } = body;
  if (looksRandom(fullName)) return "Name looks like random letters";
  if (companyName && looksRandom(companyName)) return "Business name looks like random letters";
  if (LINK.test(String(fullName || "")) || LINK.test(String(companyName || ""))) return "Link in the name";

  // Distributor form: "Location: <city>, <state>" and other labelled lines.
  const lines = String(message || "").split("\n").map((l) => l.replace(/^[A-Za-z ]+:\s*/, "")).filter(Boolean);
  const randomLines = lines.filter((l) => looksRandom(l)).length;
  if (lines.length && randomLines / lines.length >= 0.5) return "Message looks like random letters";
  if (looksRandom(subject) && randomLines > 0) return "Subject and message look like random letters";

  const links = (String(message || "").match(/https?:\/\//gi) || []).length;
  if (links > 2) return "Several links in the message";

  return null;
};
