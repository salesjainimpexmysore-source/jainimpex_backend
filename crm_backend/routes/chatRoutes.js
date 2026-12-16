import express from 'express';
import {
  getConversations,
  getConversation,
  getMessages,
  sendMessage,
  markResolved,
  createCreditNoteFromConversation
} from '../app/controllers/chatController.js';
import { protect } from '../middleware/authMiddleware.js';
import { logActivity } from '../middleware/activityLogMiddleware.js';

const router = express.Router();

// All routes are protected
router.use(protect);

// Conversation routes (for web interface) - avoid ActivityLog writes on high-frequency GET polls
router.get('/conversations', getConversations);
router.get('/conversations/:id', getConversation);
router.patch('/conversations/:id/resolve', logActivity("Chat", "Marked conversation as resolved", "UPDATE"), markResolved);

// Message routes
router.get('/conversations/:id/messages', getMessages);
router.post('/conversations/:id/messages', logActivity("Chat", "Sent message", "CREATE"), sendMessage);

// Credit note creation from conversation
router.post('/conversations/:id/create-credit-note', logActivity("Chat", "Created credit note from conversation", "CREATE"), createCreditNoteFromConversation);

export default router;

