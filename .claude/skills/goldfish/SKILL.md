---
name: goldfish
description: Check that a text is understood by a reader who knows nothing about how it came to be - the title and description of a pull request, an issue, a code comment, a name in the code, a text on the page. Use after the normal review and before a pull request is opened or merged, or when someone calls a text unclear or slop.
---

You know too much to judge your own text. A goldfish, a small model that remembers nothing of the work, reads it and explains it back.

1. **Write down the truth first**, in one or two sentences, from the change itself: what was wrong, and what is different now. For a comment or a name: what the reader must know to use this code safely.
2. **Start a fresh Haiku subagent** with only the text, as its reader meets it, and one line about the project. A comment or a name goes with the code around it. No diff, no issue, no hint, no tools. Ask it, word for word:

   > Explain this in your own words, without reusing its names or phrases.
   > 1. What went wrong before? Give one concrete example.
   > 2. What does someone notice now?
   > 3. Which words could mean more than one thing here, or must be explained before you could act on this? At most five, the worst first.
   >
   > If the text does not say, answer "it does not say". Under 150 words.

   For a comment or a name, ask instead of 1 and 2: "When would you use this, and what goes wrong if someone gets it wrong?"
3. **Compare with the truth yourself**; the goldfish does not notice that it is wrong. The text fails if the answer is wrong, vaguer than the truth, only echoes the text, or says "it does not say" about something the reader needs. In answer 3, look for words with two meanings and for private shorthand (test numbers, rule names, "the stack"). A word that the project's README explains is no failure.
4. **Rewrite, and ask a new goldfish**, never the same one. Make the text more precise, not simpler: name the exact thing, when it happens and what follows from it. Use a term of the project only for what it means there, and always the same term for the same thing. Replace a vague word instead of adding an explanation to it. Then check the new text against the change again, because a goldfish also understands a text that is untrue. After two failed rewrites the change itself may be the muddle: tell whoever reviews it.

The goldfish judges the wording. It does not say whether the code is right.
