# Delete a bot

Put **Delete bot** at the bottom of **Edit bot** on both clients and in the conversation row menu. Confirm with the saved name and explain that deletion permanently removes this bot’s chat, memory, skills, routines and workflows. Cancel keeps edits. Stop voice preview before confirmation.

## Approaches

Deleting only the profile would leave private data and schedules behind. Instead, remove the bot and its owned data in one database transaction. Block removal of the last bot, bots in active tasks and bots used in another owner’s saved workflow. Seed Marvin and Scout only when initializing an empty database. After local or remote removal, leave the deleted chat and discard its draft, pending reports and audio without affecting other bots.

Use the existing Go, plain web and SwiftUI clients. No deployment. Test only with disposable data.

## Grok Bot comparison

Compare the same tasks, using the official Grok Bot desktop guide, mobile screenshots and product documentation as reference. Keep Marvin’s identity and native controls. Include the chat-list shortcut as well as a visible action in each editor. Improve navigation, composer and message readability, voice actions, recovery and automation where the rendered experience shows friction.

Ten separate `agy` Gemini Helium reviewers each inspect one area. Use the same scoring anchors across rounds, fresh conversations, and the actual screenshots. Gate: all ten scored, arithmetic mean at least 9/10, no blockers. Keep the prompts, verdicts and proof locally.
