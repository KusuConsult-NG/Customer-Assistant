import React from 'react';
import Link from 'next/link';

/**
 * Sign-up is closed to the public (owner, 23 Dec 2026): the platform operator
 * creates an agency and its staff are invited. The address stays, because old
 * links point here, and it says what to do instead.
 */
export default function RegisterPage() {
  return (
    <div className="flex min-h-screen w-full items-center justify-center p-6 bg-slate-50 dark:bg-slate-900">
      <div className="w-full max-w-md space-y-6 p-8 rounded-2xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
        <h1 className="text-2xl font-bold text-slate-900 dark:text-white">Accounts are by invitation</h1>
        <p className="text-sm text-slate-700 dark:text-slate-300">
          This platform is for staff of State ministries, departments and agencies. Ask your agency&apos;s administrator to
          invite you. The invitation email has a link to set your password.
        </p>
        <Link href="/login" className="block text-center w-full py-3 rounded-xl bg-brand-600 hover:bg-brand-700 text-white font-medium">
          Go to sign in
        </Link>
      </div>
    </div>
  );
}
