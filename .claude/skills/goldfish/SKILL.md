---
name: goldfish
description: Check and correct the wording of a text about the project - the title and description of a pull request, an issue, a code comment, a name in the code, a text on the page. A small model without knowledge of the change explains the text back, and lists informal, figurative and compressed phrases. Use after the normal review and before a pull request is opened or merged, or when someone calls a text unclear or slop.
---

An author who knows the change cannot judge whether the text about it is clear. A small model that knows only the project's README, called the goldfish here, can show what the text does not say and where its language is careless.

1. **Write down the facts first**, in one or two sentences for each change, from the change itself: what was wrong, and what is different now. For a comment or a name: what a reader must know to use this code safely. For an issue: what goes wrong today, and what should be true once it is done. For a text on the page: when it is shown, and what the person can do then.
2. **Ask two new Haiku subagents**, one for each prompt. Each reads the project's README.md first. Paste the text into the prompt as its reader sees it, and a comment or a name with the code around it. Do not give a link, a diff or a hint, and tell them to use no other file or tool. If you cannot start a subagent, leave this check out and say so.

   **Meaning:**
   > Explain the text in your own words, without reusing its names or phrases.
   > 1. For each change it describes: what went wrong before, with one concrete example, and what does someone notice now? Where the text does not say, answer "it does not say"; do not fill it in from the README.
   > 2. Does it use a word that has a meaning in the project for something else, or for two things? Name each.
   > 3. Which other words must be explained before you could act on this? At most five, the worst first.
   >
   > Under 220 words.

   For a comment or a name, replace question 1 with: "When would you use this, and what goes wrong if someone uses it wrongly?" For an issue: "What goes wrong today, with one concrete example, and what should be true once it is done?" For a text on the page: "When do you see this, and what do you do next?"

   **Language:**
   > Quote every phrase in the text that is informal, figurative, or compressed so that words are missing: a dropped subject, verb or object, a code name used as an ordinary word, a private shorthand. For each, give an exact wording in a full sentence. Then quote each sentence that can be deleted without losing information. If there is nothing, say "nothing". Under 250 words.

3. **Compare the answers with the facts.** The goldfish does not notice when it is wrong, and it misses some words with two meanings, so look for those yourself. The text fails if the explanation is wrong, vaguer than the facts, or only repeats the text, or if "it does not say" concerns something the reader needs.
4. **Correct the text.**
   - Name the exact thing, the condition and the effect. Use a term of the project only for what it means there, and one term for one thing.
   - Write full sentences with a subject and a verb. A name, a title and the first line of a comment may be a phrase, if it names the exact thing. Write out what a shorthand stands for, or leave it out, unless its reader can look it up right there.
   - Replace informal and figurative phrases with literal ones. "GitHub took the release" becomes "GitHub accepted the release".
   - Delete sentences that add no information: introductions, repetitions, how the work went.
   - The quoted phrases are suggestions. The goldfish always finds some, also in a good text, and it often replaces a correct term of the project, such as "tick", with a vague one. Stop when only trifles are left.
5. **Check the corrected text** against the change again, because the goldfish also understands a text that is untrue. Then ask two new subagents, never the same ones. After two failed corrections the change itself may be unclear: tell whoever reviews it.

This checks the wording. It does not show whether the code is right.
