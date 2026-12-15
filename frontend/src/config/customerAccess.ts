/**
 * Panel feedback #1: a new customer account can only apply for a New connection.
 * Once the Commercial Department gives them a CAN (after the Application Fee is
 * paid) they are a registered customer and can file every other concern.
 * The backend enforces the same rule.
 */
import type { User } from '../models/types';

export const NEW_CONNECTION_TYPE = 'new-connection';

export const isRegisteredCustomer = (user: Pick<User, 'accountNumber'> | null | undefined): boolean =>
  String(user?.accountNumber ?? '').trim() !== '';

/** A customer who has no CAN yet. */
export const isApplicantCustomer = (user: Pick<User, 'role' | 'accountNumber'> | null | undefined): boolean =>
  user?.role === 'customer' && !isRegisteredCustomer(user);
