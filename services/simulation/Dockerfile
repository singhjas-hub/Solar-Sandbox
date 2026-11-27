FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app
COPY tests ./tests
ENV PORT=8000
EXPOSE 8000
# 1 worker process per container; scale by adding replicas (keeps the outage-demo state per replica)
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT} --workers ${WORKERS:-1}"]
ENV SERVICE_NAME=simulation
