export const ORDER_PHONE_ERROR = "Введите 10 цифр номера после +7 или 8";

export function normalizeOrderPhone(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value.length > 24 || !/^\+?\d[\d\s()-]*$/.test(value)) return null;

  const digits = value.replace(/\D/g, "");
  if (value.startsWith("+")) return /^7\d{10}$/.test(digits) ? digits : null;
  if (/^[78]\d{10}$/.test(digits)) return "7" + digits.slice(1);

  // Начальная 7 или 8 в десяти цифрах может быть префиксом неполного номера.
  return /^[^78]\d{9}$/.test(digits) ? "7" + digits : null;
}
