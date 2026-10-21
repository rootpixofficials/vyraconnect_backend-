import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma';
import { normalizeMobile } from './auth.controller';

/**
 * Extracts customer id or mobile from request (params, query, body, or Bearer JWT)
 */
function extractCustomerIdentifier(req: Request): { id?: string; mobile?: string } {
  // 1. Check path params
  if (req.params.id && req.params.id !== 'undefined') {
    return { id: req.params.id };
  }

  // 2. Check query params
  if (req.query.id) return { id: String(req.query.id) };
  if (req.query.mobile) return { mobile: normalizeMobile(String(req.query.mobile)) };

  // 3. Check body
  if (req.body.id || req.body.customerId) return { id: req.body.id || req.body.customerId };
  if (req.body.mobile) return { mobile: normalizeMobile(req.body.mobile) };

  // 4. Check Bearer token in Authorization header
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      const token = authHeader.split(' ')[1];
      const jwtSecret = process.env.JWT_SECRET || 'vyra_super_secure_jwt_token_2026';
      const decoded: any = jwt.verify(token, jwtSecret);
      if (decoded.id) return { id: decoded.id };
      if (decoded.mobile) return { mobile: normalizeMobile(decoded.mobile) };
    } catch {
      // Ignore token decode failure and proceed to validation
    }
  }

  return {};
}

/**
 * GET /api/customer/profile/:id?
 * Retrieves full customer profile including linked vehicles, emergency contacts, and active QR scanner tags.
 */
export const getProfile = async (req: Request, res: Response) => {
  try {
    const { id, mobile } = extractCustomerIdentifier(req);

    if (!id && !mobile) {
      return res.status(400).json({ error: 'Customer ID, mobile number, or valid authorization token is required' });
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
      return res.status(404).json({ error: 'Customer profile not found' });
    }

    return res.status(200).json({
      success: true,
      customer
    });
  } catch (error: any) {
    console.error('Get profile error:', error);
    return res.status(500).json({ error: 'Failed to retrieve profile', details: error.message });
  }
};

/**
 * PATCH /api/customer/profile/:id?
 * Updates customer profile details (name, email, address, city, state, pincode, profile_image, emergency contact).
 */
export const updateProfile = async (req: Request, res: Response) => {
  try {
    const { id, mobile } = extractCustomerIdentifier(req);

    if (!id && !mobile) {
      return res.status(400).json({ error: 'Customer ID, mobile number, or valid authorization token is required' });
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

    const updateData: any = {};
    if (full_name !== undefined || name !== undefined) {
      updateData.full_name = full_name || name;
    }
    if (email !== undefined) updateData.email = email;
    if (profile_image !== undefined) updateData.profile_image = profile_image;
    if (address !== undefined) updateData.address = address;
    if (city !== undefined) updateData.city = city;
    if (state !== undefined) updateData.state = state;
    if (pincode !== undefined) updateData.pincode = pincode;
    if (status !== undefined) updateData.status = status;

    // Check if updating mobile number
    const targetNewMobile = new_mobile || (bodyMobile && bodyMobile !== existingCustomer.mobile ? bodyMobile : null);
    if (targetNewMobile) {
      const normalizedNew = normalizeMobile(targetNewMobile);
      const duplicate = await prisma.customer.findUnique({ where: { mobile: normalizedNew } });
      if (duplicate && duplicate.id !== existingCustomer.id) {
        return res.status(409).json({ error: 'A customer with this new mobile number already exists' });
      }
      updateData.mobile = normalizedNew;
    }

    // 1. Update Customer Record
    const updatedCustomer = await prisma.customer.update({
      where: { id: existingCustomer.id },
      data: updateData
    });

    // 2. Update or Create Emergency Contact if provided
    const eName = emergencyName || emergency_contact?.name;
    const eMobile = emergencyMobile || emergency_contact?.mobile;
    const eRel = emergencyRelationship || emergency_contact?.relationship || 'Emergency Contact';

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
    return res.status(500).json({ error: 'Failed to update profile', details: error.message });
  }
};
