FROM python:3.13-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /opt/workspace
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY *.py aliases.json ./
COPY web/ ./web/
CMD ["python", "app.py"]
