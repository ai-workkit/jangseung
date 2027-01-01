/**
 * 폴더의 스택을 알아내는 시험이 쓰는 폴더들(#1300 ①). 이름 → (파일 → 글).
 * 대부분은 `lib/server/project-detect.test.ts`의 고정물이다: 그 시험은 규칙 하나씩을 보고, 여기서는 제안 전체의 글을 기준 사진으로 고정한다
 */
export const detectFixtures: Record<string, Record<string, string>> = {
  "next-pnpm": {
    "package.json": "{\"name\":\"shop\",\"dependencies\":{\"next\":\"16.0.0\",\"react\":\"19.0.0\"}}",
    "pnpm-lock.yaml": "",
  },
  "next-and-spring": {
    "frontend/package.json": "{\"name\":\"shop\",\"dependencies\":{\"next\":\"16.0.0\",\"react\":\"19.0.0\"}}",
    "frontend/package-lock.json": "{}",
    "backend/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
    "backend/gradlew": "#!/bin/sh",
    "backend/src/main/resources/application.properties": "server.port=9090\n",
    "node_modules/next/package.json": "{\"name\":\"shop\",\"dependencies\":{\"next\":\"16.0.0\",\"react\":\"19.0.0\"}}",
  },
  "fastapi-and-maven": {
    "api/requirements.txt": "fastapi==0.115\nuvicorn\n",
    "api/app/main.py": "from fastapi import FastAPI\n\nserver = FastAPI()\n",
    "legacy/pom.xml": "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent></project>",
  },
  "gradle-subproject": {
    "settings.gradle": "rootProject.name = 'pay'\ninclude 'commerce'\n",
    "commerce/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
  },
  "pnpm-workspace": {
    "pnpm-workspace.yaml": "packages:\n  - 'frontend'\n",
    "package.json": "{\"name\":\"monorepo\",\"private\":true,\"workspaces\":[\"frontend\"]}",
    "pnpm-lock.yaml": "",
    "frontend/package.json": "{\"name\":\"shop\",\"dependencies\":{\"next\":\"16.0.0\",\"react\":\"19.0.0\"}}",
  },
  "spring-compose": {
    "build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\ndependencies {\n  implementation 'org.springframework.boot:spring-boot-starter-data-jpa'\n  runtimeOnly 'org.postgresql:postgresql'\n}",
    "src/main/resources/application.properties": "spring.datasource.url=jdbc:postgresql://localhost:5432/app\nspring.data.redis.host=localhost\n",
    "compose.yaml": "services:\n  db:\n    image: postgres:17-alpine\n    ports: [\"5432:5432\"]\n    environment:\n      POSTGRES_DB: shop\n      POSTGRES_USER: shopuser\n      POSTGRES_PASSWORD: shopsecret\n    healthcheck:\n      test: [\"CMD-SHELL\", \"pg_isready -U shopuser -d shop\"]\n  cache:\n    image: redis:7-alpine\n  app:\n    build: { context: . }\n    depends_on: [db, cache]\n",
  },
  "mysql-kafka": {
    "build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\ndependencies {\n  implementation 'org.springframework.boot:spring-boot-starter-data-jpa'\n  runtimeOnly 'com.mysql:mysql-connector-j'\n}",
    "src/main/resources/application.properties": "spring.datasource.url=jdbc:mysql://localhost:3306/becommerce\nspring.kafka.bootstrap-servers=localhost:9092\n",
    "compose.yaml": "services:\n  mysql:\n    image: mysql:8.4\n    ports: [\"3306:3306\"]\n    environment:\n      MYSQL_DATABASE: becommerce\n      MYSQL_USER: becommerce\n      MYSQL_PASSWORD: becommerce\n      MYSQL_ROOT_PASSWORD: root\n  kafka:\n    image: apache/kafka:3.8.0\n    ports: [\"9092:9092\"]\n    environment:\n      KAFKA_ADVERTISED_LISTENERS: \"PLAINTEXT://localhost:9092,INTERNAL://kafka:29092\"\n  app:\n    profiles: [\"app\"]\n    build: { context: . }\n    depends_on: [mysql, kafka]\n",
  },
  "env-file": {
    "build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\ndependencies {\n  implementation 'org.springframework.boot:spring-boot-starter-data-jpa'\n  runtimeOnly 'com.mysql:mysql-connector-j'\n}",
    "src/main/resources/application.properties": "spring.datasource.url=jdbc:mysql://localhost:3306/edumeet\n",
    "compose.yaml": "services:\n  mysql:\n    image: mysql:8.0\n    container_name: edumeet-mysql\n    env_file: .env\n    ports: [\"3306:3306\"]\n  redis:\n    image: redis:7-alpine\n    container_name: edumeet-redis\n    command: redis-server --appendonly yes\n  app:\n    image: ${DOCKER_HUB_REPO}:${IMAGE_TAG:-latest}\n    env_file: .env\n    depends_on: [mysql, redis]\n",
    ".env": "MYSQL_ROOT_PASSWORD=super-secret-value\nMYSQL_DATABASE=real_db\n",
  },
  "frontend-url-compose": {
    "frontend/package.json": "{\"name\":\"shop\",\"dependencies\":{\"next\":\"16.0.0\",\"react\":\"19.0.0\"}}",
    "frontend/package-lock.json": "{}",
    "backend/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
    "backend/gradlew": "#!/bin/sh",
    "docker-compose.yml": "services:\n  backend:\n    build: { context: ./backend, dockerfile: Dockerfile }\n    environment:\n      APP_CORS_ALLOWED_ORIGIN_PATTERNS: \"${CORS_ALLOWED_ORIGINS:-http://localhost:*,http://127.0.0.1:*}\"\n  frontend:\n    build: { context: ./frontend, dockerfile: Dockerfile }\n    environment:\n      NEXT_PUBLIC_API_BASE_URL: ${NEXT_PUBLIC_API_BASE_URL:-http://localhost:${BACKEND_PORT:-8080}/api}\n",
  },
  "backend-by-port": {
    "frontend/package.json": "{\"name\":\"shop\",\"dependencies\":{\"next\":\"16.0.0\",\"react\":\"19.0.0\"}}",
    "frontend/package-lock.json": "{}",
    "frontend/lib/api.ts": "export const SPRING_API = process.env.SPRING_API ?? 'http://localhost:9090';\n",
    "commerce/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
    "payments/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
    "payments/src/main/resources/application.properties": "server.port=9090\n",
  },
  "backend-ambiguous": {
    "frontend/package.json": "{\"name\":\"shop\",\"dependencies\":{\"next\":\"16.0.0\",\"react\":\"19.0.0\"}}",
    "frontend/package-lock.json": "{}",
    "frontend/lib/api.ts": "export const SPRING_API = process.env.SPRING_API ?? 'http://localhost:8080';\n",
    "commerce/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
    "payments/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
  },
  "frontend-url-readme": {
    "frontend/package.json": "{\"name\":\"shop\",\"dependencies\":{\"next\":\"16.0.0\",\"react\":\"19.0.0\"}}",
    "frontend/package-lock.json": "{}",
    "frontend/README.md": "# web\n\n```bash\nAPI_MODE=real SPRING_API=http://localhost:8080 npm run dev\n```\n",
    "backend/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
    "backend/gradlew": "#!/bin/sh",
  },
  "wrapper-in-parent": {
    "gradlew": "#!/bin/sh",
    "gradle/wrapper/gradle-wrapper.properties": "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.12-bin.zip\n",
    "commerce/settings.gradle": "rootProject.name = 'be-commerce'\n",
    "commerce/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
  },
  "module-outside": {
    "commerce/settings.gradle": "rootProject.name = 'be-commerce'\ninclude(':media')\nproject(':media').projectDir = file('../media')\n",
    "commerce/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
    "media/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
  },
  "maven-modules": {
    "commerce/pom.xml": "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent><modules><module>../media</module></modules></project>",
    "media/pom.xml": "<project></project>",
  },
  "fastapi-testcontainers": {
    "pyproject.toml": "[project]\ndependencies = [\"fastapi\", \"pytest\", \"testcontainers\"]\n",
    "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
  },
  "nested-apps": {
    "gradlew": "#!/bin/sh",
    "commerce/settings.gradle": "rootProject.name = 'be-commerce'\n",
    "commerce/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
    "commerce/consumer-app/settings.gradle": "rootProject.name = 'be-commerce-consumer'\n",
    "commerce/consumer-app/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
    "apps/web/package.json": "{\"name\":\"shop\",\"dependencies\":{\"next\":\"16.0.0\",\"react\":\"19.0.0\"}}",
    "apps/web/package-lock.json": "{}",
    "k6/bench.js": "// 부하 테스트 스크립트\n",
    "tools/fds/requirements.txt": "fastapi\n",
    "tools/fds/main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
    "docs/README.md": "# 문서\n",
    "scripts/deploy.sh": "#!/bin/sh\n",
  },
  "too-many": {
    "commerce/build.gradle": "plugins { id 'org.springframework.boot' version '3.5.0' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies { implementation 'org.springframework.boot:spring-boot-starter-actuator' }",
    "commerce/gradlew": "#!/bin/sh",
    "apps/svc1/package.json": "{\"dependencies\":{\"next\":\"16.0.0\"}}",
    "apps/svc1/package-lock.json": "{}",
    "apps/svc2/package.json": "{\"dependencies\":{\"next\":\"16.0.0\"}}",
    "apps/svc2/package-lock.json": "{}",
    "apps/svc3/package.json": "{\"dependencies\":{\"next\":\"16.0.0\"}}",
    "apps/svc3/package-lock.json": "{}",
    "apps/svc4/package.json": "{\"dependencies\":{\"next\":\"16.0.0\"}}",
    "apps/svc4/package-lock.json": "{}",
    "apps/svc5/package.json": "{\"dependencies\":{\"next\":\"16.0.0\"}}",
    "apps/svc5/package-lock.json": "{}",
    "apps/svc6/package.json": "{\"dependencies\":{\"next\":\"16.0.0\"}}",
    "apps/svc6/package-lock.json": "{}",
    "apps/svc7/package.json": "{\"dependencies\":{\"next\":\"16.0.0\"}}",
    "apps/svc7/package-lock.json": "{}",
    "apps/svc8/package.json": "{\"dependencies\":{\"next\":\"16.0.0\"}}",
    "apps/svc8/package-lock.json": "{}",
  },
  "c-makefile": {
    "Makefile": "test:\n\t./run-tests\n",
    "main.c": "int main(void) { return 0; }\n",
  },
  "cmake": {
    "CMakeLists.txt": "cmake_minimum_required(VERSION 3.20)\nproject(x CXX)\nenable_testing()\n",
    "src/a.cpp": "int a() { return 1; }\n",
  },
  "python": {
    "pyproject.toml": "[project]\nname = \"x\"\n[project.optional-dependencies]\ntest = [\"pytest\"]\n",
  },
  "cargo": {
    "Cargo.toml": "[package]\nname = \"x\"\n",
  },
  "vite-npm": {
    "package.json": "{\"devDependencies\": {\"vite\": \"7\"}, \"scripts\": {\"dev\": \"vite\"}}",
  },
  "node-library": {
    "package.json": "{\"packageManager\": \"pnpm@9\", \"scripts\": {\"test\": \"vitest run\", \"check\": \"tsc\"}}",
    "Makefile": "build:\n\ntest: build\n\ttrue\n",
  },
  "ruby": {
    "Gemfile": "source 'x'\ngem 'rspec'\n",
  },
  "gradle-plain": {
    "build.gradle": "plugins { id \"java\" }",
    "gradlew": "",
  },
  "unknown": {
    "readme.md": "",
  },
  "next-postgres": {
    "web/package.json": "{\"dependencies\": {\"next\": \"16\"}}",
    "api/build.gradle": "id 'org.springframework.boot'\nimplementation 'org.springframework.boot:spring-boot-starter-data-jpa'\nruntimeOnly 'org.postgresql:postgresql'\n",
  },
};
