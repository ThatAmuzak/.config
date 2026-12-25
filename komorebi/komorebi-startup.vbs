' Launch komorebi headless (no console window)
CreateObject("WScript.Shell").Run _
    """C:\Users\risha\scoop\apps\komorebi\current\komorebi.exe""" & _
    " -c ""C:\Users\risha\.config\komorebi\komorebi.json""" & _
    " --clean-state", 0, False
