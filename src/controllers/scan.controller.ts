import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma';
import { QrService } from '../services/qr.service';
import { normalizeMobile, findCustomerByMobile, formatCustomerResponse } from './auth.controller';

export const getScanDetails = async (req: Request, res: Response) => {
  try {
    const { token } = req.params;
    if (!token) return res.status(400).json({ error: 'Token is required' });

    const qr = await prisma.qrCode.findUnique({
      where: { qr_token: token },
      include: {
        customer: {
          include: {
            vehicles: true,
            emergency_contacts: true
          }
        }
      }
    });

    if (!qr) return res.status(404).json({ error: 'Invalid QR Code' });

    // Track Scan Request Info
    const ua = req.headers['user-agent'] || '';
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    
    // Validate Expiry dynamically
    let currentStatus = qr.status;
    if (currentStatus === 'ACTIVE' && qr.expires_at && new Date() > qr.expires_at) {
      currentStatus = 'EXPIRED';
      // Auto-update DB if expired
      await prisma.qrCode.update({ where: { id: qr.id }, data: { status: 'EXPIRED' } });
    }

    let scanResult = 'SUCCESS';
    if (currentStatus === 'BLOCKED') scanResult = 'BLOCKED_REJECT';
    else if (currentStatus === 'REPLACED') scanResult = 'REPLACED_REJECT';
    else if (currentStatus === 'EXPIRED') scanResult = 'EXPIRED_REJECT';

    // Log the scan asynchronously
    prisma.qrScanLog.create({
      data: {
        qr_id: qr.id,
        scan_result: scanResult,
        resulting_status: currentStatus,
        device_type: ua.includes('Mobile') ? 'Mobile' : 'Desktop',
        browser: ua,
        ip_address: String(ip),
      }
    }).catch(err => console.error('Failed to log scan:', err));

    // Handle Rejected States
    if (currentStatus === 'BLOCKED') {
      return res.status(403).json({ error: 'This QR code has been blocked.', status: currentStatus, qr: { status: currentStatus } });
    }
    if (currentStatus === 'REPLACED') {
      return res.status(403).json({ error: 'This QR code has been replaced with a newer version.', status: currentStatus, qr: { status: currentStatus } });
    }
    if (currentStatus === 'EXPIRED') {
      return res.status(403).json({ error: 'This QR code has expired.', status: currentStatus, qr: { status: currentStatus } });
    }

    return res.status(200).json({ qr: { ...qr, status: currentStatus } });
  } catch (error) {
    console.error('Scan detail error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

export const registerQr = async (req: Request, res: Response) => {
  try {
    const { token } = req.params;
    const { 
      fullName, name, mobile: rawMobile, phone, email, address, city, state, pincode, 
      vehicleType, registrationNumber, make, model, color,
      emergencyName, emergencyRelationship, emergencyMobile
    } = req.body;

    const qr = await prisma.qrCode.findUnique({ where: { qr_token: token } });
    if (!qr) return res.status(404).json({ success: false, error: 'Invalid QR Code' });
    
    // Status check
    if (qr.status === 'ACTIVE' || qr.status === 'ACTIVATED') {
      return res.status(400).json({ success: false, error: 'QR Code is already registered and active' });
    }
    if (qr.status === 'BLOCKED' || qr.status === 'REPLACED' || qr.status === 'EXPIRED') {
      return res.status(400).json({ success: false, error: `Cannot register QR code. Status is ${qr.status}` });
    }

    const inputMobile = rawMobile || phone;
    if (!inputMobile) {
      return res.status(400).json({ success: false, error: 'Mobile number is required' });
    }

    const mobile = normalizeMobile(inputMobile);
    if (!mobile || mobile.length < 10) {
      return res.status(400).json({ success: false, error: 'Please provide a valid 10-digit mobile number' });
    }

    const customerName = fullName || name || 'Customer';

    return await prisma.$transaction(async (tx) => {
      // 1. Create or Find Customer by Mobile (normalized)
      let customer = await findCustomerByMobile(inputMobile, true);
      if (!customer) {
        const customer_code = `CUST-${Math.floor(100000 + Math.random() * 900000)}`;
        customer = await tx.customer.create({
          data: {
            customer_code,
            full_name: customerName,
            mobile,
            email: email || null,
            address: address || null,
            city: city || null,
            state: state || null,
            pincode: pincode || null,
            otp_verified: true,
            status: 'ACTIVE'
          },
          include: {
            vehicles: true,
            emergency_contacts: true,
            qr_codes: true
          }
        });
      } else {
        // Update existing customer info if provided
        await tx.customer.update({
          where: { id: customer.id },
          data: {
            full_name: customerName || customer.full_name,
            otp_verified: true,
            ...(email && !customer.email ? { email } : {}),
            ...(address && !customer.address ? { address } : {}),
            ...(city && !customer.city ? { city } : {}),
            ...(state && !customer.state ? { state } : {}),
            ...(pincode && !customer.pincode ? { pincode } : {})
          }
        });
      }

      // 2. Find or Create Vehicle
      if (registrationNumber && String(registrationNumber).trim()) {
        const cleanPlate = String(registrationNumber).trim().toUpperCase();
        let vehicle = await tx.vehicle.findUnique({ where: { registration_number: cleanPlate } });
        if (!vehicle) {
          vehicle = await tx.vehicle.create({
            data: {
              customer_id: customer.id,
              vehicle_type: vehicleType || 'Four Wheeler',
              registration_number: cleanPlate,
              make: make || null,
              model: model || null,
              color: color || null,
              status: 'ACTIVE'
            }
          });
        } else if (vehicle.customer_id !== customer.id) {
          await tx.vehicle.update({
            where: { id: vehicle.id },
            data: { customer_id: customer.id }
          });
        }
      }

      // 3. Create Emergency Contact if provided
      if (emergencyName && emergencyMobile) {
        const cleanEmerMobile = normalizeMobile(emergencyMobile);
        const existingContact = await tx.emergencyContact.findFirst({
          where: { customer_id: customer.id, mobile: cleanEmerMobile }
        });
        if (!existingContact) {
          await tx.emergencyContact.create({
            data: {
              customer_id: customer.id,
              name: emergencyName,
              relationship: emergencyRelationship || 'Relative',
              mobile: cleanEmerMobile,
              is_primary: true
            }
          });
        }
      }

      // 4. Update QR Code & Create Audit
      const now = new Date();
      const expiresAt = new Date(now);
      expiresAt.setFullYear(expiresAt.getFullYear() + 10);

      const updatedQr = await tx.qrCode.update({
        where: { id: qr.id },
        data: {
          customer_id: customer.id,
          status: 'ACTIVE',
          activated_at: now,
          expires_at: expiresAt
        }
      });

      await tx.qrAuditLog.create({
        data: {
          qr_id: qr.id,
          customer_id: customer.id,
          action: "ACTIVATED",
          reason: "Customer self-registration",
          old_status: qr.status,
          new_status: "ACTIVE",
          metadata: JSON.stringify({ expires_at: expiresAt })
        }
      });

      // Generate JWT Session Token
      const jwtSecret = process.env.JWT_SECRET || 'vyra_super_secure_jwt_token_2026';
      const tokenStr = jwt.sign(
        {
          id: customer.id,
          customer_code: customer.customer_code,
          mobile: customer.mobile,
          role: 'CUSTOMER'
        },
        jwtSecret,
        { expiresIn: '30d' }
      );

      const formatted = formatCustomerResponse(customer);

      return res.status(200).json({ 
        success: true, 
        message: 'Registration successful', 
        token: tokenStr,
        user: formatted,
        customer: formatted,
        data: formatted,
        qr: updatedQr 
      });
    });
  } catch (error: any) {
    console.error('Registration error:', error);
    return res.status(500).json({ success: false, error: 'Internal server error', details: error.message });
  }
};
