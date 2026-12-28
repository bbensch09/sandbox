import { NextResponse } from 'next/server';
import { isAllowedUser } from '@/lib/auth';

/** Lets the UI hide controls the server would refuse anyway. */
export async function GET() {
  return NextResponse.json({ canEdit: await isAllowedUser() });
}
