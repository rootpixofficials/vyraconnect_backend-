import { Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

export const getCustomers = async (req: Request, res: Response) => {
  try {
    const customers = await prisma.customer.findMany({
      include: {
        emergency_contacts: {
          orderBy: { priority: 'asc' }
        },
        vehicles: true,
        qr_codes: true
      },
      orderBy: { created_at: 'desc' }
    });
    res.json(customers);
  } catch (error) {
    console.error('getCustomers error:', error);
    res.status(500).json({ error: 'Failed to fetch customers' });
  }
};

export const getCustomerById = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const customer = await prisma.customer.findUnique({
      where: { id },
      include: {
        emergency_contacts: true,
        vehicles: true,
        qr_codes: true
      }
    });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.json(customer);
  } catch (error) {
    console.error('getCustomerById error:', error);
    res.status(500).json({ error: 'Failed to fetch customer' });
  }
};

export const createCustomer = async (req: Request, res: Response) => {
  try {
    const { 
      full_name, name, mobile, email, status,
      emergencyName, emergencyMobile, emergencyRelationship 
    } = req.body;

    const custName = full_name || name || 'Customer';
    const cleanMobile = String(mobile || '').replace(/[^0-9]/g, '');
    const customer_code = `CUST-${Math.floor(100000 + Math.random() * 900000)}`;

    const customer = await prisma.customer.create({
      data: {
        customer_code,
        full_name: custName,
        mobile: cleanMobile,
        email: email || null,
        status: status || 'ACTIVE',
        otp_verified: true,
        ...(emergencyMobile ? {
          emergency_contacts: {
            create: [{
              name: emergencyName || 'Emergency Contact',
              mobile: String(emergencyMobile).replace(/[^0-9]/g, ''),
              relationship: emergencyRelationship || 'Relative',
              is_primary: true
            }]
          }
        } : {})
      },
      include: {
        emergency_contacts: true,
        vehicles: true,
        qr_codes: true
      }
    });
    res.status(201).json(customer);
  } catch (error: any) {
    console.error('createCustomer error:', error);
    res.status(500).json({ error: error.message || 'Failed to create customer' });
  }
};

export const updateCustomer = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { 
      full_name, name, mobile, email, status, address, city, state, pincode,
      emergencyName, emergencyMobile, emergencyRelationship, emergencyContactId,
      vehicleId, vehiclePlate, registration_number, vehicleType, vehicle_type
    } = req.body;

    const updateData: any = {};
    if (full_name !== undefined || name !== undefined) updateData.full_name = full_name || name;
    if (mobile !== undefined) updateData.mobile = String(mobile).replace(/[^0-9]/g, '');
    if (email !== undefined) updateData.email = email;
    if (status !== undefined) updateData.status = status;
    if (address !== undefined) updateData.address = address;
    if (city !== undefined) updateData.city = city;
    if (state !== undefined) updateData.state = state;
    if (pincode !== undefined) updateData.pincode = pincode;

    await prisma.customer.update({
      where: { id },
      data: updateData
    });

    // Update or create Emergency Contact if emergencyMobile is provided
    if (emergencyMobile !== undefined && String(emergencyMobile).trim()) {
      const cleanEmerMobile = String(emergencyMobile).replace(/[^0-9]/g, '');
      const emerName = emergencyName || 'Emergency Contact';
      const emerRel = emergencyRelationship || 'Relative';

      if (emergencyContactId) {
        await prisma.emergencyContact.update({
          where: { id: emergencyContactId },
          data: {
            name: emerName,
            mobile: cleanEmerMobile,
            relationship: emerRel
          }
        });
      } else {
        const existingPrimary = await prisma.emergencyContact.findFirst({
          where: { customer_id: id, is_primary: true }
        }) || await prisma.emergencyContact.findFirst({
          where: { customer_id: id }
        });

        if (existingPrimary) {
          await prisma.emergencyContact.update({
            where: { id: existingPrimary.id },
            data: {
              name: emerName,
              mobile: cleanEmerMobile,
              relationship: emerRel
            }
          });
        } else {
          await prisma.emergencyContact.create({
            data: {
              customer_id: id,
              name: emerName,
              mobile: cleanEmerMobile,
              relationship: emerRel,
              is_primary: true
            }
          });
        }
      }
    }

    // Update or create Vehicle if vehiclePlate/registration_number or vehicleType is provided
    const inputPlate = vehiclePlate !== undefined ? vehiclePlate : registration_number;
    const inputType = vehicleType !== undefined ? vehicleType : vehicle_type;

    if (inputPlate !== undefined && String(inputPlate).trim()) {
      const cleanPlate = String(inputPlate).trim().toUpperCase();

      // Check for conflict with other customers
      const conflictingVehicle = await prisma.vehicle.findFirst({
        where: {
          registration_number: cleanPlate,
          customer_id: { not: id }
        }
      });

      if (conflictingVehicle) {
        return res.status(400).json({ error: 'This vehicle registration number is already registered to another customer' });
      }

      const existingVehicle = vehicleId 
        ? await prisma.vehicle.findUnique({ where: { id: vehicleId } })
        : await prisma.vehicle.findFirst({ where: { customer_id: id } });

      if (existingVehicle) {
        await prisma.vehicle.update({
          where: { id: existingVehicle.id },
          data: {
            registration_number: cleanPlate,
            ...(inputType ? { vehicle_type: inputType } : {})
          }
        });
      } else {
        await prisma.vehicle.create({
          data: {
            customer_id: id,
            registration_number: cleanPlate,
            vehicle_type: inputType || 'Four Wheeler',
            status: 'ACTIVE'
          }
        });
      }
    } else if (inputType !== undefined && String(inputType).trim()) {
      const existingVehicle = vehicleId 
        ? await prisma.vehicle.findUnique({ where: { id: vehicleId } })
        : await prisma.vehicle.findFirst({ where: { customer_id: id } });

      if (existingVehicle) {
        await prisma.vehicle.update({
          where: { id: existingVehicle.id },
          data: { vehicle_type: inputType }
        });
      }
    }

    const updatedCustomer = await prisma.customer.findUnique({
      where: { id },
      include: {
        emergency_contacts: true,
        vehicles: true,
        qr_codes: true
      }
    });

    res.json(updatedCustomer);
  } catch (error: any) {
    console.error('updateCustomer error:', error);
    res.status(500).json({ error: error.message || 'Failed to update customer' });
  }
};

export const updateCustomerStatus = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const customer = await prisma.customer.update({
      where: { id },
      data: { status },
      include: {
        emergency_contacts: true,
        vehicles: true,
        qr_codes: true
      }
    });
    res.json(customer);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update customer status' });
  }
};

export const deleteCustomer = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await prisma.customer.delete({ where: { id } });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete customer (may have dependent records)' });
  }
};

