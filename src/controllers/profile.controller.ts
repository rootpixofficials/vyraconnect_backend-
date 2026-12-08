import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import { normalizeMobile, isValidIndianMobile } from './auth.controller';

/**
 * The customer this request may act on: a customer only ever gets their own
 * record (a different :id is refused); staff may name any customer by id or mobile.
 */
function resolveTarget(req: Request): { id?: string; mobile?: string; forbidden?: boolean } {
  const auth = req.auth;
  if (!auth) return {};
  const pathId = req.params.id && req.params.id !== 'undefined' ? String(req.params.id) : '';
  if (auth.kind === 'customer') {
    if (pathId && pathId !== auth.customerId) return { forbidden: true };
    return { id: auth.customerId };
  }
  if (pathId) return { id: pathId };
  if (req.query.id) return { id: String(req.query.id) };
  if (req.query.mobile) return { mobile: normalizeMobile(String(req.query.mobile)) };
  if (req.body?.id || req.body?.customerId) return { id: String(req.body.id || req.body.customerId) };
  return {};
}

/**
 * GET /api/customer/profile/:id?
 * Retrieves full customer profile including linked vehicles, emergency contacts, and active QR scanner tags.
 */
export const getProfile = async (req: Request, res: Response) => {
  try {
    const { id, mobile, forbidden } = resolveTarget(req);
    if (forbidden) {
      return res.status(403).json({ error: 'You can only access your own profile' });
    }
    if (!id && !mobile) {
      return res.status(400).json({ error: 'Customer ID or mobile number is required' });
    }

    const whereClause: any = {};
    if (id) whereClause.id = id;
    else if (mobile) whereClause.mobile = mobile;

    const customer = await prisma.customer.findUnique({
      where: whereClause,
      include: {
        vehicles: {
          select: {
            id: true,
            vehicle_type: true,
            registration_number: true,
            make: true,
            model: true,
            variant: true,
            color: true,
            status: true,
            created_at: true
          }
        },
        emergency_contacts: {
          select: {
            id: true,
            name: true,
            relationship: true,
            mobile: true,
            is_primary: true,
            status: true
          }
        },
        qr_codes: {
          select: {
            id: true,
            qr_serial: true,
            qr_token: true,
            qr_url: true,
            status: true,
            activated_at: true,
            expires_at: true
          }
        }
      }
    });

    if (!customer) {
      return res.status(404).json({ error: 'Customer profile not found', reason: 'NOT_REGISTERED' });
    }

    return res.status(200).json({
      success: true,
      customer
    });
  } catch (error: any) {
    console.error('Get profile error:', error);
    return res.status(500).json({ error: 'Failed to retrieve profile' });
  }
};

/**
 * PATCH /api/customer/profile/:id?
 * Updates customer profile details (name, email, address, city, state, pincode, profile_image, emergency contact).
 */
export const updateProfile = async (req: Request, res: Response) => {
  try {
    const { id, mobile, forbidden } = resolveTarget(req);
    if (forbidden) {
      return res.status(403).json({ error: 'You can only access your own profile' });
    }
    if (!id && !mobile) {
      return res.status(400).json({ error: 'Customer ID or mobile number is required' });
    }

    const whereClause: any = {};
    if (id) whereClause.id = id;
    else if (mobile) whereClause.mobile = mobile;

    const existingCustomer = await prisma.customer.findUnique({
      where: whereClause,
      include: { emergency_contacts: true }
    });

    if (!existingCustomer) {
      return res.status(404).json({ error: 'Customer profile not found to update' });
    }

    const {
      full_name,
      name,
      email,
      new_mobile,
      mobile: bodyMobile,
      profile_image,
      address,
      city,
      state,
      pincode,
      status,
      emergency_contact,
      emergencyName,
      emergencyMobile,
      emergencyRelationship
    } = req.body;

    const isAdmin = req.auth?.kind === 'admin';
    const text = (v: unknown, max: number) => (v === null ? null : String(v).trim().slice(0, max) || null);

    const updateData: any = {};
    if (full_name !== undefined || name !== undefined) {
      const newName = String(full_name || name || '').trim();
      if (newName.length < 3) return res.status(400).json({ error: 'Full name must be at least 3 letters' });
      updateData.full_name = newName.slice(0, 100);
    }
    if (email !== undefined) {
      const e = text(email, 150);
      if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return res.status(400).json({ error: 'Please enter a valid email address' });
      updateData.email = e;
    }
    if (pincode !== undefined) {
      const pin = text(pincode, 6);
      if (pin && !/^[1-9]\d{5}$/.test(pin)) return res.status(400).json({ error: 'Please enter a valid 6-digit PIN code' });
      updateData.pincode = pin;
    }
    if (profile_image !== undefined) updateData.profile_image = text(profile_image, 500);
    if (address !== undefined) updateData.address = text(address, 300);
    if (city !== undefined) updateData.city = text(city, 80);
    if (state !== undefined) updateData.state = text(state, 80);

    // Staff only: account status and the login mobile number.
    if (isAdmin && status !== undefined) updateData.status = String(status);
    const targetNewMobile = isAdmin ? (new_mobile || (bodyMobile && normalizeMobile(bodyMobile) !== existingCustomer.mobile ? bodyMobile : null)) : null;
    if (targetNewMobile) {
      const normalizedNew = normalizeMobile(targetNewMobile);
      if (!isValidIndianMobile(normalizedNew)) return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number' });
      const duplicate = await prisma.customer.findUnique({ where: { mobile: normalizedNew } });
      if (duplicate && duplicate.id !== existingCustomer.id) {
        return res.status(409).json({ error: 'A customer with this new mobile number already exists' });
      }
      updateData.mobile = normalizedNew;
    }

    const eName = emergencyName || emergency_contact?.name ? String(emergencyName || emergency_contact?.name).trim().slice(0, 100) : '';
    const eMobile = emergencyMobile || emergency_contact?.mobile;
    const eRel = String(emergencyRelationship || emergency_contact?.relationship || 'Emergency Contact').trim().slice(0, 40);
    if (eName && eMobile && !isValidIndianMobile(normalizeMobile(eMobile))) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit emergency contact number' });
    }

    // 1. Update Customer Record
    await prisma.customer.update({
      where: { id: existingCustomer.id },
      data: updateData
    });

    // 2. Update or Create Emergency Contact if provided
    if (eName && eMobile) {
      const primaryContact = existingCustomer.emergency_contacts.find(c => c.is_primary) || existingCustomer.emergency_contacts[0];
      if (primaryContact) {
        await prisma.emergencyContact.update({
          where: { id: primaryContact.id },
          data: {
            name: eName,
            mobile: normalizeMobile(eMobile),
            relationship: eRel
          }
        });
      } else {
        await prisma.emergencyContact.create({
          data: {
            customer_id: existingCustomer.id,
            name: eName,
            mobile: normalizeMobile(eMobile),
            relationship: eRel,
            is_primary: true
          }
        });
      }
    }

    // 3. Fetch fresh customer profile with all relationships
    const fullUpdatedProfile = await prisma.customer.findUnique({
      where: { id: existingCustomer.id },
      include: {
        vehicles: true,
        emergency_contacts: true,
        qr_codes: {
          select: {
            id: true,
            qr_serial: true,
            qr_token: true,
            qr_url: true,
            status: true
          }
        }
      }
    });

    return res.status(200).json({
      success: true,
      message: 'Profile updated successfully',
      customer: fullUpdatedProfile
    });
  } catch (error: any) {
    console.error('Update profile error:', error);
    return res.status(500).json({ error: 'Failed to update profile' });
  }
};
