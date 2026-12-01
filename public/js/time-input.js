document.addEventListener("input", (event) => {
  const field = event.target;
  if (!field.matches?.("input[data-clock]") || event.isComposing) return;

  const original = field.value;
  const shortHour = original.trim().match(/^(\d)[:.](\d{2})$/);
  const digits = shortHour ? "0" + shortHour[1] + shortHour[2] : original.replace(/\D/g, "").slice(0, 4);
  const time = digits.length > 2 ? digits.slice(0, 2) + ":" + digits.slice(2) : digits;
  if (time === original) return;

  const cursor = field.selectionStart;
  field.value = time;
  if (!shortHour && cursor != null && cursor < original.length) {
    const digitCount = original.slice(0, cursor).replace(/\D/g, "").length;
    const position = Math.min(time.length, digitCount + (digitCount > 2 && digits.length > 2 ? 1 : 0));
    field.setSelectionRange(position, position);
  }
});
