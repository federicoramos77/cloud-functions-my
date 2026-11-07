import {HistoryTurn} from "../../chat/types.js";

// Issue #7: Pablo answered a description of role-based pilot training, then
// kept restating the same praise across later unsolicited messages.

export const PILOT_TRAINING_HISTORY: HistoryTurn[] = [
  {role: "assistant", text: "how's the app going"},
  {
    role: "user",
    text: "good! I'm making the pilot training adapt to your role, " +
      "captain, first officer or instructor each get their own study flow",
  },
  {role: "assistant", text: "oh that's smart"},
  {role: "assistant", text: "gives it a way more tailored feel"},
];

export const PARAPHRASED_PRAISE: string[][] = [
  ["honestly role-based study flows make way more sense"],
  ["that's the kind of thing that's actually useful"],
  ["it could be really sticky too"],
];

export const SUBSTANTIVE_QUESTION: string[] = [
  "are you mapping the study content to each role, or letting the app adapt the content on the fly?",
];

// Captured from a real generation: fresh praise in front of a new question.
export const PRAISE_THEN_QUESTION: string[] = [
  "that's actually sick, makes way more sense than one generic path for everyone",
  "do you have the instructor flow giving more scenario stuff, like callouts and debriefs?",
];
