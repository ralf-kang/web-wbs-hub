-- docker-entrypoint.sh가 `prisma db push` 직전에 실행하는 멱등 SQL(prisma db execute).
-- 왜: User.employeeNo에 unique 제약을 새로 추가하면 db push가 "중복 값이 있으면 실패할 수 있다"는 데이터 손실 경고를 내고
--     --accept-data-loss 없이는 거부한다(2026-12-28 postgres:16 실측) → 기존 운영 DB에서 기동이 멈춘다.
--     --accept-data-loss를 엔트리포인트에 넣으면 이후 열 삭제 같은 진짜 손실 변경도 조용히 통과하므로 쓰지 않는다.
--     새 열은 전부 NULL이라 중복이 있을 수 없으므로, 열과 unique 인덱스를 여기서 먼저 만들어 db push가 "이미 같음"으로 보게 한다.
-- 첫 배포(테이블 없음)에는 아무것도 하지 않는다(db push가 전체를 만든다). 여러 번 실행해도 같다.
DO $$
BEGIN
  IF to_regclass('public."User"') IS NOT NULL THEN
    ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "employeeNo" TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS "User_employeeNo_key" ON "User"("employeeNo");
  END IF;
END $$;
