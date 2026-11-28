export type DocsSection = {
  id: string;
  title: string;
  content: string;
};

export const DOCS_SECTIONS: DocsSection[] = [
  {
    id: "what-is-rentscreen",
    title: "What is RentScreen?",
    content: `RentScreen lets you screen rental applicants automatically using an AI-powered chat interview. Instead of manually following up with every interested tenant, you set up a screening once and share a link. Applicants answer your questions in a natural conversation, and RentScreen qualifies or rejects them — no manual effort required.

The whole process has two sides:
- **You (the landlord):** Configure your property, define what you want to know, and set your requirements. Then share a link.
- **Your applicants:** Visit the link, chat with the AI, and get an instant outcome.`,
  },
  {
    id: "getting-started",
    title: "Getting Started",
    content: `When you first log in, you'll see your Properties dashboard. Each property represents a listing you want to screen applicants for.

**To create your first property:**
1. Click **New Property**
2. Give it a title (e.g. "2BR Apartment on Main St") and a short description of the rental
3. Work through the tabs — Details, Questions, Test, and the Advanced menu — to configure what you want to collect
4. Go to **Advanced > Links** and copy your shareable link
5. Send that link to anyone interested in the property

That's it. Applicants will chat with the AI, and you'll see their results in the Applicants section.`,
  },
  {
    id: "using-ai",
    title: "Using AI to Build Your Screening",
    content: `The fastest way to set up a property is to let AI do the heavy lifting. Describe your situation in plain English, and AI will create your questions, fields, and rules for you. Manual editing should be the exception — for small wording tweaks — not the rule.

**The recommended workflow:**
1. Write a detailed property description in the **Details** tab
2. Open the **Property assistant** chat (floating button, bottom-right) and describe what you want to collect
3. Review the proposed changes and apply them
4. Ask the assistant to audit your flow ("anything missing?")
5. Test your flow using the **Test** tab, then share your link

That's it. You rarely need to touch the **Advanced > Fields** menu directly — the assistant creates the fields your questions and rules need automatically.

---

**Where AI is available:**

**Property assistant chat**
The floating chat button on every property page. Use it to draft new questions, edit existing ones, add or modify rules, change variables or links, audit the current flow for gaps, or ask product questions. The assistant has full context of your property and shows a reviewable proposal before any change is applied.

---

**How to write a good prompt**

The single biggest factor in quality output is how much context you give. Vague prompts produce generic results. Specific prompts produce ready-to-use results.

**Too vague:**
"Add questions about income and pets"

**Much better:**
"I'm renting a 2-bedroom apartment for $2,400/month. I need to know: monthly income (I require 3x rent), employment status, whether they have pets (no dogs allowed), their target move-in date, and how they heard about the listing. Keep the tone friendly but professional."

The difference: the second prompt tells AI your actual numbers, your actual restrictions, and the tone you want. It doesn't need to guess.

**More tips for better prompts:**
- Include your rent amount and any income multiplier you require
- List your hard no's explicitly ("no evictions", "no smoking", "no more than 2 occupants")
- Mention the property type — a room in a shared house needs different questions than a standalone unit
- If you're editing existing questions, describe what you want changed: "Remove the question about credit score and add one about rental history instead"
- If results aren't quite right, don't edit manually — refine your prompt and regenerate

---

**Clarifying questions in chat**

If your request is ambiguous, the assistant will ask follow-up questions in chat before drafting changes. Answer them — the more context you provide, the better the output.

---

**Reviewing AI proposals**

AI always shows you what it intends to do before making any changes. You'll see new questions it wants to add, existing questions it wants to modify, and questions it wants to remove. Review the proposal, then apply or dismiss it.

If something in the proposal is off, dismiss it and try a more specific prompt rather than accepting and fixing manually.

---

**What to edit manually (and what not to)**

Manual editing is for small, final-pass changes:
- Adjusting the exact wording of a question
- Reordering questions by drag
- Changing a rule's threshold value (e.g. $7,000 → $7,500)

If you're adding new questions, removing a section, or restructuring your flow — use AI. It's faster, and it keeps your fields and questions in sync automatically.`,
  },
  {
    id: "details",
    title: "Deep Dive: Details",
    content: `The **Details** tab is the foundation of your property's screening setup.

It contains two primary elements:
- **Title:** The name of your property listing (e.g. "Sunny 2BR in Downtown"). This is visible to you in your dashboard and helps you identify the listing.
- **Description:** A free-form text area where you provide an exhaustive description of the rental.

**Why the Description is Critical:**
The description acts as the "brain" for the AI during the chat interview. When an applicant asks a question (like "Are utilities included?", "Is there parking?", or "When is the apartment available?"), the AI will scan this description to find the answer.

**Best Practices for the Details Tab:**
1. **Be Comprehensive:** Include rent amounts, deposit requirements, utility details, parking availability, pet policies, lease lengths, and move-in dates.
2. **State Requirements Clearly:** If you have strict rules (e.g., "No smoking", "Minimum 650 credit score", "Require 3x rent in monthly income"), state them here so the AI knows what your baselines are.
3. **Neighborhood & Amenities:** Add details about the neighborhood, building amenities, or transit options so the AI can answer lifestyle questions.
4. **Don't leave it blank:** A blank description means the AI will have to say "I don't have that information, please contact the landlord" for almost every applicant question.`,
  },
  {
    id: "fields",
    title: "Deep Dive: Fields (Advanced Menu)",
    content: `The **Fields** section (found under the **Advanced** menu) defines your data schema. Think of fields as the columns on a spreadsheet or the blanks on a traditional paper application form.

**How Fields Work:**
- Every piece of information you want to collect (like "Monthly Income" or "Move-in Date") must be represented as a field.
- The AI extracts data from the applicant's natural chat responses and saves it into these fields.
- Fields are the building blocks for **Questions** and **Rules**. A question asks for the field, and a rule evaluates the field.

**Field Types:**
- **Text:** Open-ended answers (e.g., Current City, Employer Name).
- **Number:** Numeric values used for math or comparisons (e.g., Monthly Income, Credit Score).
- **Date:** Specific calendar dates (e.g., Target Move-in Date).
- **Boolean (Yes/No):** True or false values (e.g., Has Pets, Has Prior Evictions).
- **Choice (Enum):** A fixed list of options the AI must categorize the answer into (e.g., Employment Status: "Employed", "Self-employed", "Retired").

**Best Practices:**
- Rely on the AI Assistant to generate fields for you. If you ask the AI to "Add a question about pets", it will automatically create a "has_pets" boolean field.
- Ensure Enum fields have clear, distinct options.
- Give every field a clear, unique name. You'll see these names in rules and formulas, e.g. \`[Monthly income]\`.`,
  },
  {
    id: "questions",
    title: "Deep Dive: Questions",
    content: `The **Questions** tab is where you design the flow of the interview.

**The Flow Editor:**
- Questions are asked in the order you define. You can drag and drop them to reorder.
- Each question must be linked to at least one **Field**. When the applicant answers the question, the AI populates the linked field(s).
- A single question can collect multiple fields (e.g., "Do you have pets, and if so, how many?" can collect both \`has_pets\` and \`pet_count\`).

**Conditional Follow-ups (Branches):**
You can create dynamic conversation paths using branches.
- If an applicant answers a certain way, you can trigger specific follow-up sub-questions.
- Example: If the applicant answers "Yes" to "Do you have pets?", the branch can ask "What kind of pets and how much do they weigh?".
- If they answer "No", the branch is skipped.

**Variables in Questions:**
You can insert variables into question text. Type \`{\` in the question box and pick a variable from the list (or click the **+** inside the box). It shows up in violet, like: "The rent is \`{Monthly rent}\` per month. Does that work for you?" Applicants see the actual value, e.g. "The rent is $2,500 per month."

**Best Practices:**
- Write questions conversationally. The AI will adopt this phrasing.
- Don't overcrowd one question. Ask about one or two related topics at a time to keep the chat natural.
- Let the AI handle edge cases. If an applicant answers multiple questions at once, the AI is smart enough to skip the questions it already has answers for.`,
  },
  {
    id: "variables",
    title: "Deep Dive: Variables (Advanced Menu)",
    content: `The **Variables** section (under the **Advanced** menu) allows you to define reusable values that act as the single source of truth for your property's numbers and policies.

**What are Variables?**
Variables are named values (like **Monthly rent** = 2500) that you can reference throughout your Questions and Rules.

**How references look:**
- \`{Variable name}\` in curly braces, shown in violet, is a **variable** (a value you set for the property).
- \`[Field name]\` in square brackets, shown in teal, is a **field** (an answer the applicant gives). Fields can be used in rules, not in question text.
- A name underlined in red doesn't match any field or variable. Check the spelling or pick it from the list.
- You never need to type exact names: type \`{\` or \`[\` in any box that accepts them (or click **+**) and choose from the list.

**How to Use Them:**
1. **In Questions:** Type \`{\` in the question text and pick a variable. Example: "Our minimum lease is \`{Lease length}\` months." If you change the lease length in the Variables tab, every question updates automatically.
2. **In Rules:** Use a variable as the value a rule compares against. Example: Reject if Monthly income is less than \`{Minimum income}\`. For dates, use the Variable toggle and add an offset, e.g. Reject if Move-in date is after \`{Availability date} + 30\` days.
3. **In Rejection Messages:** Type \`{\` in a Reject rule's message, e.g. "Your income is below our minimum of \`{Minimum income}\`." Applicants see the actual value.
4. **In Formulas:** For number rules, choose **ƒx Custom formula…** at the bottom of the field dropdown to combine fields, variables and maths. Example: \`[Monthly income] / {Monthly rent}\` is less than \`3\`.

Renaming a field or variable updates it everywhere it's used. Nothing breaks.

**Common Variables to Create:**
- **Monthly rent**: e.g., 2500
- **Minimum income**: e.g., 7500 (often 3x rent)
- **Availability date**: e.g., 2026-08-01
- **Security deposit**: e.g., 2500

**Best Practices:**
- Use variables for any number or date that might change in the future. It saves you from having to hunt down hardcoded values inside question text or rule logic.`,
  },
  {
    id: "rules",
    title: "Deep Dive: Rules (Advanced Menu)",
    content: `The **Rules** section (under the **Advanced** menu) provides a summary of all the automated screening logic embedded in your interview flow.

**How Rules Work:**
Rules in RentScreen are actually powered by the branches attached to your questions. The Rules tab aggregates all these branches and displays them in a clear, easy-to-read format.

**Rule Outcomes:**
- **Reject:** The hard disqualifier. If an applicant triggers a Reject rule (e.g., "If Has prior evictions is Yes → Reject"), the chat politely informs them they don't meet the criteria and ends the interview.
- **Follow-ups:** Navigates the applicant down a specific path of sub-questions based on their answer.
- **Continue:** The default, which just moves to the next question.

**Evaluating Logic:**
Rules evaluate the data extracted into your **Fields**.
- For Number and Date fields, you can use operators like \`<\`, \`>\`, \`<=\`, \`>=\`, \`==\`, \`!=\`.
- For Text, Boolean, and Choice fields, you use \`==\` and \`!=\`.

**Best Practices:**
- Order matters. The system evaluates questions and rules in the order they appear in the flow. Put your absolute dealbreakers (like income or evictions) early in the chat so unqualified applicants are rejected quickly, saving everyone time.`,
  },
  {
    id: "links",
    title: "Deep Dive: Links (Advanced Menu)",
    content: `The **Links** section (under the **Advanced** menu) is the final step before you go live. It contains your sharing URLs and automated hand-off links.

**Your Shareable Link:**
You will see a main URL like \`rentscreen.app/chat/your-property-slug\`.
- This is the link you post on Zillow, Craigslist, Facebook Marketplace, or send via email.
- Anyone with this link can start an interview without creating an account.
- **Debug Mode:** If you add \`?debug=1\` to the end of the URL (e.g., \`.../chat/slug?debug=1\`), you can take the interview yourself and see a real-time debugging panel showing exactly how the AI is extracting fields and evaluating rules.

**Success Hand-off Links:**
You can provide two optional URLs that are automatically presented *only* to applicants who successfully pass all your rules and finish the interview:
- **Video Tour Link:** A YouTube, Vimeo, or Google Drive link showing a walkthrough of the property.
- **Booking Link:** A Calendly or scheduling link letting the qualified applicant book an in-person viewing immediately.

**Why this is powerful:** 
It fully automates your pipeline. Unqualified leads are rejected politely, and qualified leads are automatically handed a calendar link to book a showing, all while you sleep.`,
  },
  {
    id: "ai-behavior",
    title: "Deep Dive: AI Behavior (Advanced Menu)",
    content: `The **AI Behavior** section (under the **Advanced** menu) gives you deep control over the "personality" and guardrails of the AI interviewer.

**Tone & Style:**
- **Style Instructions:** Write plain English rules for how the AI should talk. E.g., "Be warm, welcoming, and use emojis." or "Be highly professional, concise, and do not use filler words." The AI will adopt this persona.
- **Example Conversations:** Provide a sample script. If you provide a short snippet showing the exact phrasing you like, the AI will heavily mimic your style.

**Off-Topic Handling:**
Applicants often ask questions instead of answering yours. You can control how the AI reacts:
- **Redirect:** The AI will briefly acknowledge the question but immediately pivot back to the screening process.
- **Answer using description:** The AI will look at your Details tab description to answer their question before continuing.
- **Off-Topic Limit:** Set a limit on how many off-topic questions an applicant can ask before the AI forces them back to the interview to prevent abuse.

**Rejection Message:**
Customize exactly what the AI says when a rule triggers a "Reject" outcome.
- Example: "Thank you for your interest. Unfortunately, we require a minimum credit score of 650 for this property. We appreciate your time and wish you the best in your search."

**Best Practices:**
- Keep style instructions simple. "Short and friendly" is usually best.
- Always provide a polite rejection message to ensure a good applicant experience, even for those who don't qualify.`,
  },
  {
    id: "applicants",
    title: "Reviewing Applicants",
    content: `All applicant sessions are available in the **Applicants** section, accessible from the top navigation.

**Statuses:**
- **Qualified** — passed all your rules; received the booking/video links
- **Rejected** — did not meet your requirements
- **In progress** — started but hasn't finished yet

**Filtering:**
Use the status filter to focus on the group you care about. You can also filter by property if you have multiple listings.

**Applicant details:**
Click any applicant to expand their record and see:
- **Answers** — every field value the AI collected from the conversation
- **Chat history** — the full conversation transcript, message by message

**Deleting sessions:**
If you want to remove a test session or old record, use the delete button on the applicant card.`,
  },
  {
    id: "faq",
    title: "Frequently Asked Questions",
    content: `**What do applicants see?**
Applicants see a simple chat interface. There's no login required. They just answer questions in a natural back-and-forth with the AI.

**Can applicants lie?**
The AI collects self-reported answers. Like any application, it relies on honest responses. Use rules to flag answers that seem inconsistent, and always verify important details (income, references) before signing a lease.

**What if an applicant asks a question the AI doesn't know?**
The AI will only answer questions it can address using your property description. For anything else, it tells the applicant to contact you directly.

**Can I have multiple properties?**
Yes — create as many properties as you need. Each has its own fields, questions, rules, and share link.

**How do I test my setup before sharing it?**
Use the **Test** tab in your property dashboard to simulate chats using generated personas or to jump directly to specific questions. You can also open your property's share link yourself and add \`?debug=1\` to the URL to see which fields are being extracted and how rules are evaluating in real time.

**Can I change my questions after applicants have already started?**
Yes — your configuration is live and updates apply to new sessions. Already-completed sessions are unaffected.`,
  },
];

export const DOCS_FULL_TEXT = DOCS_SECTIONS.map(
  (s) => `## ${s.title}\n\n${s.content}`,
).join("\n\n---\n\n");
