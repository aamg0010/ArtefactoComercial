CREATE TYPE "CompanyVerificationStatus" AS ENUM ('VERIFIED', 'DOUBTFUL', 'REJECTED', 'UNCHECKED');
ALTER TABLE "Company" ADD COLUMN "verificationStatus" "CompanyVerificationStatus" NOT NULL DEFAULT 'UNCHECKED', ADD COLUMN "verificationReasons" JSONB NOT NULL DEFAULT '[]', ADD COLUMN "verifiedAt" TIMESTAMP(3);
