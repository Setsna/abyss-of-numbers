// Nach einem Fehler tippt das Kind die richtige Antwort selbst an, bevor es weitergeht (Ingo, 24.11.2026:
// die Kinder tippten sofort „Weiter“ und lasen weder Hinweis noch Rechenweg). Liefert den Index des Knopfs,
// der angetippt werden muss, oder null: dann bleibt es bei „Weiter“ (Rätsel, Aufgaben ohne passenden Knopf).
export function solutionTapIndex(task) {
  const k = task?.correctIndex;
  if (!Array.isArray(task?.choices) || !Number.isInteger(k) || k < 0 || k >= task.choices.length) return null;
  if (task.usedChoices?.includes(k) || task.wrongChoices?.includes(k)) return null;
  return k;
}
