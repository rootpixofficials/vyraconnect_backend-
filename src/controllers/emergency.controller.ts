import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import { Request as Req } from 'express';
import { normalizeMobile, isValidIndianMobile } from './auth.controller';

/** A customer may only touch their own contacts; staff may touch any. */
function ownerScope(req: Req): string | null {
  return req.auth?.kind === 'customer' ? req.auth.customerId : null;
}

/** Loads a contact by id, or null when it doesn't exist or isn't this customer's. */
async function findOwnedContact(req: Req, id: string) {
  const contact = await prisma.emergencyContact.findUnique({ where: { id } });
  if (!contact) return null;
  const scope = ownerScope(req);
  if (scope && contact.customer_id !== scope) return null;
  return contact;
}

/**
 * Helper to resolve customer ID from either customerId, customerMobile, or qrToken
 */
async function resolveCustomerId(options: { customerId?: string; customerMobile?: string; qrToken?: string }): Promise<string | null> {
  const { customerId, customerMobile, qrToken } = options;

  if (customerId) {
    const cust = await prisma.customer.findUnique({ where: { id: customerId } });
    if (cust) return cust.id;
  }

  if (customerMobile) {
    const cleanMobile = normalizeMobile(customerMobile);
    const cust = await prisma.customer.findFirst({
      where: {
        OR: [
          { mobile: cleanMobile },
          { mobile: `+91${cleanMobile}` },
          { mobile: `0${cleanMobile}` }
        ]
      }
    });
    if (cust) return cust.id;
  }

  if (qrToken) {
    const qr = await prisma.qrCode.findUnique({
      where: { qr_token: qrToken },
      select: { customer_id: true }
    });
    if (qr && qr.customer_id) return qr.customer_id;
  }

  return null;
}

/**
 * Dedicated Public / Customer API to create or add emergency contact
 * POST /api/emergency-contacts
 */
export const createOrUpdateEmergencyContact = async (req: Request, res: Response) => {
  try {
    const { 
      customerId, 
      customerMobile, 
      qrToken, 
      name, 
      relationship = 'Relative', 
      mobile, 
      is_primary = true, 
      priority = 1 
    } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Emergency contact name is required' });
    }

    if (!mobile) {
      return res.status(400).json({ success: false, error: 'Emergency contact mobile number is required' });
    }

    const cleanMobile = normalizeMobile(mobile);
    if (!isValidIndianMobile(cleanMobile)) {
      return res.status(400).json({ success: false, error: 'Please provide a valid 10-digit emergency mobile number' });
    }

    // Resolve customer: a customer always adds to their own account.
    const scope = ownerScope(req);
    const resolvedCustId = scope ?? await resolveCustomerId({ customerId, customerMobile, qrToken });
    if (!resolvedCustId) {
      return res.status(404).json({ 
        success: false, 
        error: 'Customer not found. Please provide a valid customerId, customerMobile, or qrToken' 
      });
    }

    // If marked as primary, demote any other existing primary contacts
    if (is_primary) {
      await prisma.emergencyContact.updateMany({
        where: { customer_id: resolvedCustId, is_primary: true },
        data: { is_primary: false }
      }).catch(err => console.warn('Could not reset primary flag:', err));
    }

    // Check if contact with same mobile already exists for this customer
    const existing = await prisma.emergencyContact.findFirst({
      where: { customer_id: resolvedCustId, mobile: cleanMobile }
    });

    let contact;
    if (existing) {
      contact = await prisma.emergencyContact.update({
        where: { id: existing.id },
        data: {
          name: String(name).trim().slice(0, 100),
          relationship: String(relationship).trim().slice(0, 40),
          is_primary: Boolean(is_primary),
          priority: Number(priority) || 1,
          status: 'ACTIVE'
        }
      });
    } else {
      contact = await prisma.emergencyContact.create({
        data: {
          customer_id: resolvedCustId,
          name: String(name).trim().slice(0, 100),
          relationship: String(relationship).trim().slice(0, 40),
          mobile: cleanMobile,
          is_primary: Boolean(is_primary),
          priority: Number(priority) || 1,
          status: 'ACTIVE'
        }
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Emergency contact saved successfully',
      contact
    });
  } catch (error: any) {
    console.error('Error saving emergency contact:', error);
    return res.status(500).json({ success: false, error: 'Failed to save emergency contact' });
  }
};

/**
 * GET /api/emergency-contacts
 * Query params: ?customerId=... | ?customerMobile=... | ?qrToken=...
 */
export const getEmergencyContacts = async (req: Request, res: Response) => {
  try {
    const { customerId, customerMobile, qrToken } = req.query as {
      customerId?: string;
      customerMobile?: string;
      qrToken?: string;
    };

    const scope = ownerScope(req);
    if (!scope && !customerId && !customerMobile && !qrToken) {
      return res.status(400).json({ 
        success: false, 
        error: 'Query parameter required: provide customerId, customerMobile, or qrToken' 
      });
    }

    const resolvedCustId = scope ?? await resolveCustomerId({ customerId, customerMobile, qrToken });
    if (!resolvedCustId) {
      return res.status(404).json({ success: false, error: 'Customer not found' });
    }

    const contacts = await prisma.emergencyContact.findMany({
      where: { customer_id: resolvedCustId },
      orderBy: [
        { is_primary: 'desc' },
        { priority: 'asc' },
        { created_at: 'desc' }
      ]
    });

    return res.json({
      success: true,
      customerId: resolvedCustId,
      contacts
    });
  } catch (error: any) {
    console.error('Error fetching emergency contacts:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch emergency contacts' });
  }
};

/**
 * GET /api/emergency-contacts/:id
 */
export const getEmergencyContactById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const owned = await findOwnedContact(req, id);
    const contact = owned && await prisma.emergencyContact.findUnique({
      where: { id },
      include: { customer: { select: { id: true, full_name: true } } }
    });

    if (!contact) {
      return res.status(404).json({ success: false, error: 'Emergency contact not found' });
    }

    return res.json({ success: true, contact });
  } catch (error: any) {
    console.error('Emergency contact error:', error?.message); return res.status(500).json({ success: false, error: 'Something went wrong' });
  }
};

/**
 * PUT /api/emergency-contacts/:id
 */
export const updateEmergencyContact = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, relationship, mobile, is_primary, priority, status } = req.body;

    const existing = await findOwnedContact(req, id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Emergency contact not found' });
    }

    const updateData: any = {};
    if (name !== undefined) {
      const cleanName = String(name).trim();
      if (cleanName.length < 2) return res.status(400).json({ success: false, error: 'Please enter the contact name' });
      updateData.name = cleanName.slice(0, 100);
    }
    if (relationship !== undefined) updateData.relationship = String(relationship).trim().slice(0, 40);
    if (mobile !== undefined) {
      const cleanMobile = normalizeMobile(mobile);
      if (!isValidIndianMobile(cleanMobile)) {
        return res.status(400).json({ success: false, error: 'Please provide a valid 10-digit emergency mobile number' });
      }
      updateData.mobile = cleanMobile;
    }
    if (is_primary !== undefined) {
      updateData.is_primary = Boolean(is_primary);
      if (updateData.is_primary) {
        await prisma.emergencyContact.updateMany({
          where: { customer_id: existing.customer_id, id: { not: id } },
          data: { is_primary: false }
        });
      }
    }
    if (priority !== undefined) updateData.priority = Number(priority) || 1;
    if (status !== undefined && ['ACTIVE', 'INACTIVE'].includes(String(status))) updateData.status = String(status);

    const updated = await prisma.emergencyContact.update({
      where: { id },
      data: updateData
    });

    return res.json({
      success: true,
      message: 'Emergency contact updated successfully',
      contact: updated
    });
  } catch (error: any) {
    console.error('Emergency contact error:', error?.message); return res.status(500).json({ success: false, error: 'Something went wrong' });
  }
};

/**
 * DELETE /api/emergency-contacts/:id
 */
export const removeEmergencyContact = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await findOwnedContact(req, id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Emergency contact not found' });
    }

    await prisma.emergencyContact.delete({ where: { id } });
    return res.json({ success: true, message: 'Emergency contact removed successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: 'Failed to remove emergency contact' });
  }
};

/**
 * Legacy admin route compatibility:
 * POST /api/admin/emergency/customers/:customerId/contacts
 */
export const addEmergencyContact = async (req: Request, res: Response) => {
  try {
    const { customerId } = req.params;
    const { name, relationship, mobile, priority, is_primary } = req.body;
    const cleanMobile = normalizeMobile(mobile || '');
    if (!isValidIndianMobile(cleanMobile)) {
      return res.status(400).json({ error: 'Please provide a valid 10-digit emergency mobile number' });
    }
    if (ownerScope(req) && ownerScope(req) !== customerId) {
      return res.status(403).json({ error: 'You can only add contacts to your own account' });
    }

    const contact = await prisma.emergencyContact.create({
      data: {
        customer_id: customerId,
        name: name || 'Emergency Contact',
        relationship: relationship || 'Relative',
        mobile: cleanMobile,
        priority: priority ? Number(priority) : 1,
        is_primary: Boolean(is_primary)
      }
    });

    return res.status(201).json(contact);
  } catch (error) {
    return res.status(500).json({ error: 'Failed to add emergency contact' });
  }
};

