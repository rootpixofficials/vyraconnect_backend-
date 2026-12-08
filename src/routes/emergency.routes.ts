import { Router } from 'express';
import {
  createOrUpdateEmergencyContact,
  getEmergencyContacts,
  getEmergencyContactById,
  updateEmergencyContact,
  removeEmergencyContact,
  addEmergencyContact
} from '../controllers/emergency.controller';

const router = Router();

// Dedicated Emergency Contacts API
// POST /api/emergency-contacts (create / update emergency contact)
router.post('/', createOrUpdateEmergencyContact);

// GET /api/emergency-contacts (list for customer by ?customerId=... or ?customerMobile=... or ?qrToken=...)
router.get('/', getEmergencyContacts);

// Single contact by ID
router.get('/:id', getEmergencyContactById);
router.put('/:id', updateEmergencyContact);
router.patch('/:id', updateEmergencyContact);
router.delete('/:id', removeEmergencyContact);

// Legacy admin route backwards-compatibility
router.post('/customers/:customerId/contacts', addEmergencyContact);

export default router;

